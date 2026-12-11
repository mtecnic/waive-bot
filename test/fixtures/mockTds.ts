/**
 * A scripted server that speaks enough of SQL Server's wire protocol (TDS
 * 7.4) to test a client without a database: the pre-login exchange,
 * encryption started inside pre-login packets, the sign-in message, batches,
 * the token stream of an answer, transactions, and the attention signal. It
 * stores nothing and understands no SQL: a test says what each batch is
 * answered with, down to the bytes of a column's type and of each value.
 *
 *   const ms = await startMockTds({ password: 'pw' });
 *   ms.on(/FROM customers/, { columns: [col.int('id'), col.nvarchar('name')], rows: [[val.int(1), val.nvarchar('Ada')]] });
 *   ms.received            every batch text, exactly as it arrived
 *   ms.attentions          how many attention signals arrived
 *   ms.sessions            one record per connection that sent a sign-in
 *   await ms.close()
 *
 * BEGIN TRANSACTION, COMMIT TRANSACTION, ROLLBACK TRANSACTION and SET are
 * answered without being scripted; the server names each transaction it
 * opens and records the name the client sends back with every batch.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { TdsHandshakeWrap } from '../../src/agent-host/connectors/db/mssql';

export interface MockTdsColumn {
  name: string;
  /** The bytes that describe the column's type, as they travel. */
  typeInfo: Buffer;
}

export interface MockTdsReply {
  columns?: MockTdsColumn[];
  /** Each value as the bytes it travels as (see `val`). Null is left out of the row when `nbc` is set. */
  rows?: (Buffer | null)[][];
  /** Send rows in the compact form that lists empty values in a bitmap. */
  nbc?: boolean;
  /** Generates this many rows `[n, 'row n']` (int, nvarchar), a few at a time. */
  generate?: number;
  /** Keep sending past the session's SET ROWCOUNT. */
  ignoreRowCount?: boolean;
  affected?: number;
  error?: { number: number; message: string };
  /** A notice sent before the answer. */
  info?: string;
  delayMs?: number;
  hang?: boolean;
  /** Report the app's transaction as committed by this batch. */
  endsTransaction?: boolean;
  /** Finish this many statements in the one batch (two or more is a text of several statements). */
  statements?: number;
}

export interface MockTdsSession {
  user: string;
  database: string;
  /** The password as the client sent it, unscrambled. */
  password: string;
  appName: string;
  hostName: string;
  serverName: string;
  tdsVersion: number;
  /** What the client asked for in its pre-login message: 0 login only, 1 on, 2 not supported, 3 required. */
  encryptionAsked: number;
  encrypted: boolean;
  signedIn: boolean;
  closed: boolean;
  rowsSent: number;
  rowCount: number;
  /** The transaction name the client sent with each batch, in hex. */
  descriptors: string[];
}

export interface MockTds {
  host: string;
  port: number;
  received: string[];
  attentions: number;
  sessions: MockTdsSession[];
  connections: number;
  on(match: RegExp | string, reply: MockTdsReply | ((sql: string) => MockTdsReply)): void;
  openSessions(): number;
  close(): Promise<void>;
}

export interface MockTdsOptions {
  user?: string;
  password?: string;
  database?: string;
  /** Offer encryption with this key and certificate. */
  tls?: { key: string; cert: string };
  /** What the pre-login answer says about encryption. By default "on" with `tls`, otherwise "not supported". */
  encryption?: 'on' | 'required' | 'not-supported';
  /** Send these bytes right behind the pre-login answer (someone talking before encryption starts). */
  earlyBytes?: Buffer;
  silent?: boolean;
  /** Tell the client to use packets of this size, and use it. Small sizes make values span packets. */
  packetSize?: number;
  /** Never acknowledge an attention signal. */
  ignoreAttention?: boolean;
  /** Tell the client at sign-in to go to another server instead. */
  routing?: boolean;
}

const u8 = (value: number): Buffer => Buffer.from([value & 0xff]);
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value & 0xffff, 0);
  return out;
};
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0, 0);
  return out;
};
const u64 = (value: bigint | number): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value), 0);
  return out;
};
const wide = (text: string): Buffer => Buffer.from(text, 'utf16le');
const bVarchar = (text: string): Buffer => Buffer.concat([u8(text.length), wide(text)]);
const usVarchar = (text: string): Buffer => Buffer.concat([u16(text.length), wide(text)]);

/** Latin1_General (locale 0x0409), no special flags. */
export const COLLATION_LATIN = Buffer.from([0x09, 0x04, 0xd0, 0x00, 0x34]);
/** The same with the "stored as UTF-8" flag. */
export const COLLATION_UTF8 = Buffer.from([0x09, 0x04, 0xd0, 0x04, 0x00]);
/** Russian (locale 0x0419): Windows code page 1251. */
export const COLLATION_CYRILLIC = Buffer.from([0x19, 0x04, 0xd0, 0x00, 0x00]);

/** Columns, by the bytes that describe their type. */
export const col = {
  int: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x38]) }),
  intN: (name: string, size = 4): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x26, size]) }),
  bigint: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x7f]) }),
  bitN: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x68, 1]) }),
  floatN: (name: string, size = 8): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x6d, size]) }),
  moneyN: (name: string, size = 8): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x6e, size]) }),
  datetimeN: (name: string, size = 8): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x6f, size]) }),
  decimal: (name: string, precision: number, scale: number): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x6a, 17, precision, scale]) }),
  guid: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x24, 16]) }),
  date: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x28]) }),
  time: (name: string, scale = 7): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x29, scale]) }),
  datetime2: (name: string, scale = 7): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x2a, scale]) }),
  datetimeoffset: (name: string, scale = 7): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x2b, scale]) }),
  nvarchar: (name: string, chars = 4000): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0xe7), u16(chars * 2), COLLATION_LATIN]) }),
  nvarcharMax: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0xe7), u16(0xffff), COLLATION_LATIN]) }),
  varchar: (name: string, collation: Buffer = COLLATION_LATIN): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0xa7), u16(8000), collation]) }),
  varbinary: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0xa5), u16(8000)]) }),
  varbinaryMax: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0xa5), u16(0xffff)]) }),
  xml: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0xf1, 0]) }),
  ntext: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0x63), u32(0x7fffffff), COLLATION_LATIN, u8(1), usVarchar('notes')]) }),
  variant: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.concat([u8(0x62), u32(8016)]) }),
  /** A type number no client is expected to know. */
  unknown: (name: string): MockTdsColumn => ({ name, typeInfo: Buffer.from([0x01]) }),
};

const lengthTagged = (bytes: Buffer): Buffer => Buffer.concat([u8(bytes.length), bytes]);

/** Values, as the bytes they travel as. */
export const val = {
  int: (value: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeInt32LE(value, 0);
    return out;
  },
  intN: (value: number | bigint | null, size = 4): Buffer => {
    if (value === null) return u8(0);
    const out = Buffer.alloc(size);
    if (size === 8) out.writeBigInt64LE(BigInt(value), 0);
    else if (size === 1) out.writeUInt8(Number(value), 0);
    else out.writeIntLE(Number(value), 0, size);
    return lengthTagged(out);
  },
  bigint: (value: bigint): Buffer => {
    const out = Buffer.alloc(8);
    out.writeBigInt64LE(value, 0);
    return out;
  },
  bitN: (value: boolean | null): Buffer => (value === null ? u8(0) : Buffer.from([1, value ? 1 : 0])),
  floatN: (value: number | null, size = 8): Buffer => {
    if (value === null) return u8(0);
    const out = Buffer.alloc(size);
    if (size === 8) out.writeDoubleLE(value, 0);
    else out.writeFloatLE(value, 0);
    return lengthTagged(out);
  },
  /** Money in ten-thousandths. */
  moneyN: (tenThousandths: bigint, size = 8): Buffer => {
    const out = Buffer.alloc(size);
    if (size === 4) out.writeInt32LE(Number(tenThousandths), 0);
    else {
      out.writeInt32LE(Number(tenThousandths >> 32n), 0);
      out.writeUInt32LE(Number(tenThousandths & 0xffffffffn), 4);
    }
    return lengthTagged(out);
  },
  /** Days since 1900-01-01 and three-hundredths of a second since midnight. */
  datetimeN: (days: number, ticks: number): Buffer => {
    const out = Buffer.alloc(8);
    out.writeInt32LE(days, 0);
    out.writeUInt32LE(ticks, 4);
    return lengthTagged(out);
  },
  /** The digits without the decimal point, as a whole number. */
  decimal: (unscaled: bigint | null): Buffer => {
    if (unscaled === null) return u8(0);
    const out = Buffer.alloc(17);
    out[0] = unscaled < 0n ? 0 : 1;
    let left = unscaled < 0n ? -unscaled : unscaled;
    for (let i = 1; i < 17; i += 1) {
      out[i] = Number(left & 0xffn);
      left >>= 8n;
    }
    return lengthTagged(out);
  },
  /** Sixteen bytes in the order the server sends them. */
  guid: (bytes: Buffer | null): Buffer => (bytes === null ? u8(0) : lengthTagged(bytes)),
  /** Days since 0001-01-01. */
  date: (days: number | null): Buffer => {
    if (days === null) return u8(0);
    const out = Buffer.alloc(3);
    out.writeUIntLE(days, 0, 3);
    return lengthTagged(out);
  },
  /** Units of 10^-scale seconds since midnight; then, for the longer kinds, days since 0001-01-01 and minutes from UTC. */
  time: (units: bigint, scale = 7, days?: number, offsetMinutes?: number): Buffer => {
    const size = scale <= 2 ? 3 : scale <= 4 ? 4 : 5;
    const parts: Buffer[] = [Buffer.alloc(size)];
    let left = units;
    for (let i = 0; i < size; i += 1) {
      (parts[0] as Buffer)[i] = Number(left & 0xffn);
      left >>= 8n;
    }
    if (days !== undefined) {
      const date = Buffer.alloc(3);
      date.writeUIntLE(days, 0, 3);
      parts.push(date);
    }
    if (offsetMinutes !== undefined) {
      const offset = Buffer.alloc(2);
      offset.writeInt16LE(offsetMinutes, 0);
      parts.push(offset);
    }
    return lengthTagged(Buffer.concat(parts));
  },
  nvarchar: (text: string | null): Buffer => (text === null ? u16(0xffff) : Buffer.concat([u16(text.length * 2), wide(text)])),
  varchar: (bytes: Buffer | null): Buffer => (bytes === null ? u16(0xffff) : Buffer.concat([u16(bytes.length), bytes])),
  /** A value of unlimited length, sent in pieces of `chunk` bytes. */
  plp: (bytes: Buffer | null, chunk = 1000): Buffer => {
    if (bytes === null) return u64(0xffffffffffffffffn);
    const parts: Buffer[] = [u64(bytes.length)];
    for (let at = 0; at < bytes.length; at += chunk) {
      const piece = bytes.subarray(at, at + chunk);
      parts.push(u32(piece.length), piece);
    }
    parts.push(u32(0));
    return Buffer.concat(parts);
  },
  /** An old-style long text: a pointer, a timestamp, then the text. */
  ntext: (text: string | null): Buffer => (text === null ? u8(0) : Buffer.concat([u8(16), Buffer.alloc(16, 0xab), Buffer.alloc(8), u32(text.length * 2), wide(text)])),
  /** A value that carries its own type: the type's number, its properties, then the value. */
  variant: (baseType: number, props: Buffer, data: Buffer): Buffer => Buffer.concat([u32(2 + props.length + data.length), u8(baseType), u8(props.length), props, data]),
  wide,
};

function packets(type: number, data: Buffer, packetSize: number, final = true): Buffer {
  const room = packetSize - 8;
  const parts: Buffer[] = [];
  let at = 0;
  do {
    const length = Math.min(room, data.length - at);
    const head = Buffer.alloc(8);
    head[0] = type;
    head[1] = final && at + length >= data.length ? 1 : 0;
    head.writeUInt16BE(length + 8, 2);
    parts.push(head, data.subarray(at, at + length));
    at += length;
  } while (at < data.length);
  return Buffer.concat(parts);
}

const done = (status: number, rows = 0, token = 0xfd): Buffer => Buffer.concat([u8(token), u16(status), u16(0), u64(rows)]);
const message = (token: number, number: number, text: string, klass: number): Buffer => {
  const body = Buffer.concat([u32(number), u8(1), u8(klass), usVarchar(text), bVarchar('mock'), bVarchar(''), u32(1)]);
  return Buffer.concat([u8(token), u16(body.length), body]);
};
const envChange = (type: number, next: Buffer, previous: Buffer): Buffer => {
  const body = Buffer.concat([u8(type), next, previous]);
  return Buffer.concat([u8(0xe3), u16(body.length), body]);
};

export async function startMockTds(options: MockTdsOptions = {}): Promise<MockTds> {
  const user = options.user ?? 'reader';
  const password = options.password ?? 'mock-db-password';
  const database = options.database ?? 'shop';
  const scripts: { match: RegExp | string; reply: MockTdsReply | ((sql: string) => MockTdsReply) }[] = [];
  const sockets = new Set<Duplex>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const api: MockTds = {
    host: '127.0.0.1',
    port: 0,
    received: [],
    attentions: 0,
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

  const replyFor = (sql: string): MockTdsReply => {
    for (const script of scripts) {
      const hit = typeof script.match === 'string' ? sql === script.match : script.match.test(sql);
      if (hit) return typeof script.reply === 'function' ? script.reply(sql) : script.reply;
    }
    if (/^(SET|IF @@TRANCOUNT|COMMIT TRANSACTION|ROLLBACK TRANSACTION|BEGIN TRANSACTION)\b/i.test(sql)) return {};
    if (/^SELECT 1$/i.test(sql)) return { columns: [col.int('')], rows: [[val.int(1)]] };
    return { error: { number: 102, message: `Incorrect syntax near '${sql.slice(0, 20)}'.` } };
  };

  const serve = (raw: net.Socket): void => {
    api.connections += 1;
    sockets.add(raw);
    raw.on('error', () => undefined);
    raw.on('close', () => sockets.delete(raw));
    if (options.silent === true) return;

    let stream: Duplex = raw;
    let buffer: Buffer = Buffer.alloc(0);
    let parts: Buffer[] = [];
    let packetSize = 4096;
    let session: MockTdsSession | null = null;
    let encryptionAsked = 2;
    let transaction: Buffer | null = null;
    /** Stops whatever answer is being produced; set while one is. */
    let stopRunning: (() => void) | null = null;

    /** `final` false sends a piece of an answer that is still going on. */
    const send = (tokens: Buffer, final = true): void => {
      if (!stream.destroyed) stream.write(packets(0x04, tokens, packetSize, final));
    };

    const onPrelogin = (body: Buffer): void => {
      for (let at = 0; at + 5 <= body.length && body[at] !== 0xff; at += 5) {
        if (body[at] === 1) encryptionAsked = body[body.readUInt16BE(at + 1)] as number;
      }
      const offered = options.encryption ?? (options.tls !== undefined ? 'on' : 'not-supported');
      const answer = offered === 'on' ? 1 : offered === 'required' ? 3 : 2;
      const head = Buffer.from([0x00, 0, 11, 0, 6, 0x01, 0, 17, 0, 1, 0xff]);
      raw.write(Buffer.concat([packets(0x04, Buffer.concat([head, Buffer.from([16, 0, 0, 0, 0, 0]), u8(answer)]), 4096), options.earlyBytes ?? Buffer.alloc(0)]));
      if (options.tls !== undefined && answer !== 2 && encryptionAsked !== 2) {
        // The handshake travels wrapped in pre-login packets; the wrap lets bytes through unchanged once the client stops wrapping.
        raw.removeAllListeners('data');
        const wrap = new TdsHandshakeWrap(raw);
        wrap.on('error', () => undefined);
        const secure = new tls.TLSSocket(wrap, { isServer: true, secureContext: tls.createSecureContext({ key: options.tls.key, cert: options.tls.cert, maxVersion: 'TLSv1.2' }) });
        secure.on('error', () => undefined);
        sockets.add(secure);
        stream = secure;
        buffer = Buffer.alloc(0);
        secure.on('data', onData);
      }
    };

    const onLogin = (body: Buffer): void => {
      const field = (index: number): Buffer => {
        const at = 36 + index * 4;
        return body.subarray(body.readUInt16LE(at), body.readUInt16LE(at) + body.readUInt16LE(at + 2) * 2);
      };
      const scrambled = Buffer.from(field(2));
      for (let i = 0; i < scrambled.length; i += 1) {
        const value = (scrambled[i] as number) ^ 0xa5;
        scrambled[i] = ((value << 4) & 0xf0) | (value >> 4);
      }
      session = {
        user: field(1).toString('utf16le'),
        database: field(8).toString('utf16le'),
        password: scrambled.toString('utf16le'),
        appName: field(3).toString('utf16le'),
        hostName: field(0).toString('utf16le'),
        serverName: field(4).toString('utf16le'),
        tdsVersion: body.readUInt32LE(4),
        encryptionAsked,
        encrypted: stream !== raw,
        signedIn: false,
        closed: false,
        rowsSent: 0,
        rowCount: 0,
        descriptors: [],
      };
      api.sessions.push(session);
      const mine = session;
      stream.on('close', () => {
        mine.closed = true;
      });
      if (session.user !== user || session.password !== password) {
        send(Buffer.concat([message(0xaa, 18456, `Login failed for user '${session.user}'.`, 14), done(0x02)]));
        stream.end();
        return;
      }
      if (session.database !== database) {
        send(Buffer.concat([message(0xaa, 4060, `Cannot open database "${session.database}" requested by the login. The login failed.`, 11), message(0xaa, 18456, `Login failed for user '${session.user}'.`, 14), done(0x02)]));
        stream.end();
        return;
      }
      session.signedIn = true;
      const parts: Buffer[] = [envChange(1, bVarchar(database), bVarchar('master')), message(0xab, 5701, `Changed database context to '${database}'.`, 0)];
      if (options.routing === true) parts.push(envChange(20, Buffer.concat([u16(5), u8(0), u16(1433), u16(0)]), u16(0)));
      const loginAck = Buffer.concat([u8(1), u32(0x74000004), bVarchar('Mock SQL Server'), Buffer.from([16, 0, 0, 0])]);
      parts.push(Buffer.concat([u8(0xad), u16(loginAck.length), loginAck]));
      if (options.packetSize !== undefined) parts.push(envChange(4, bVarchar(String(options.packetSize)), bVarchar('4096')));
      parts.push(done(0));
      send(Buffer.concat(parts));
      if (options.packetSize !== undefined) packetSize = options.packetSize;
    };

    const onBatch = (body: Buffer): void => {
      const headers = body.readUInt32LE(0);
      const sql = body.toString('utf16le', headers);
      if (session !== null) session.descriptors.push(body.subarray(10, 18).toString('hex'));
      api.received.push(sql);
      const rowCount = /SET ROWCOUNT (\d+)/i.exec(sql);
      if (rowCount !== null && session !== null) session.rowCount = Number(rowCount[1]);
      const reply = replyFor(sql);
      if (reply.hang === true) {
        stopRunning = () => undefined;
        return;
      }
      const answer = (): void => {
        if (stream.destroyed) return;
        const parts: Buffer[] = [];
        if (reply.info !== undefined) parts.push(message(0xab, 0, reply.info, 0));
        if (reply.error !== undefined) {
          parts.push(message(0xaa, reply.error.number, reply.error.message, 16), done(0x02));
          send(Buffer.concat(parts));
          return;
        }
        if (/BEGIN TRANSACTION/i.test(sql)) {
          transaction = randomBytes(8);
          parts.push(envChange(8, Buffer.concat([u8(8), transaction]), u8(0)));
        }
        if (transaction !== null && (/^COMMIT TRANSACTION/i.test(sql) || /ROLLBACK TRANSACTION/i.test(sql) || reply.endsTransaction === true)) {
          parts.push(envChange(/ROLLBACK/i.test(sql) ? 10 : 9, u8(0), Buffer.concat([u8(8), transaction])));
          transaction = null;
        }
        const statements = reply.statements ?? 1;
        const finish = (rows: number): Buffer => {
          const tokens: Buffer[] = [];
          for (let i = 0; i < statements; i += 1) tokens.push(done((i < statements - 1 ? 0x01 : 0) | 0x10, rows));
          return Buffer.concat(tokens);
        };
        if (reply.columns === undefined && reply.generate === undefined) {
          parts.push(reply.affected !== undefined ? finish(reply.affected) : done(0));
          send(Buffer.concat(parts));
          return;
        }
        const columns = reply.columns ?? [col.int('n'), col.nvarchar('label')];
        parts.push(Buffer.concat([u8(0x81), u16(columns.length), ...columns.map((column) => Buffer.concat([u32(0), u16(0), column.typeInfo, bVarchar(column.name)]))]));
        const row = (values: (Buffer | null)[]): Buffer => {
          if (reply.nbc !== true) return Buffer.concat([u8(0xd1), ...values.map((value) => value ?? Buffer.alloc(0))]);
          const bitmap = Buffer.alloc(Math.ceil(values.length / 8));
          values.forEach((value, index) => {
            if (value === null) bitmap[index >> 3] = (bitmap[index >> 3] as number) | (1 << (index & 7));
          });
          return Buffer.concat([u8(0xd2), bitmap, ...values.filter((value): value is Buffer => value !== null)]);
        };
        if (reply.generate !== undefined) {
          const cap = reply.ignoreRowCount === true || session === null || session.rowCount === 0 ? Number.POSITIVE_INFINITY : session.rowCount;
          const total = Math.min(reply.generate, cap);
          const mine = session;
          let n = 0;
          let stopped = false;
          stopRunning = () => {
            stopped = true;
          };
          send(Buffer.concat(parts), false);
          // A few rows per turn of the event loop, each piece sent as it is made, so "stop" is noticed before
          // everything is written.
          const pump = (): void => {
            if (stream.destroyed || stopped) return;
            const rows: Buffer[] = [];
            for (let i = 0; i < 50 && n < total; i += 1) {
              n += 1;
              rows.push(row([val.int(n), val.nvarchar(`row ${n}`)]));
            }
            if (mine !== null) mine.rowsSent = n;
            if (n < total) {
              send(Buffer.concat(rows), false);
              timers.add(setTimeout(pump, 1));
            } else {
              stopRunning = null;
              send(Buffer.concat([...rows, finish(total)]));
            }
          };
          pump();
          return;
        }
        const rows = reply.rows ?? [];
        for (const values of rows) parts.push(row(values));
        parts.push(finish(rows.length));
        send(Buffer.concat(parts));
      };
      if (reply.delayMs !== undefined) {
        const timer = setTimeout(() => {
          stopRunning = null;
          answer();
        }, reply.delayMs);
        timers.add(timer);
        stopRunning = () => clearTimeout(timer);
      } else answer();
    };

    const onAttention = (): void => {
      api.attentions += 1;
      if (options.ignoreAttention === true) return;
      stopRunning?.();
      stopRunning = null;
      send(done(0x20));
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const length = buffer.readUInt16BE(2);
        if (length < 8 || buffer.length < length) return;
        const type = buffer[0] as number;
        const last = ((buffer[1] as number) & 1) !== 0;
        parts.push(buffer.subarray(8, length));
        buffer = buffer.subarray(length);
        if (!last) continue;
        const body = Buffer.concat(parts);
        parts = [];
        const before = stream;
        if (type === 0x12) onPrelogin(body);
        else if (type === 0x10) onLogin(body);
        else if (type === 0x01) onBatch(body);
        else if (type === 0x06) onAttention();
        // Once encryption starts, the plain socket is no longer read here.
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
