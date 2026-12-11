import { lookup as dnsLookup } from 'node:dns/promises';
import { Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import type { DbSchema } from '../../../shared/connectors';
import { defaultDbPort } from '../../../shared/connectors';
import { assembleSchema, DbError, MAX_CELL_CHARS, MAX_SCHEMA_COLUMNS, MAX_SCHEMA_TABLES, plainValue } from './driver';
import type { DatabaseDriver, DbSession, QueryLimits, QueryResult } from './driver';
import { ByteReader, dial, privateAddressOf, secure } from './wire';
import type { HostLookup } from './wire';

/**
 * A small Microsoft SQL Server client: enough of the Tabular Data Stream
 * protocol (TDS 7.4) to sign in with a SQL Server user name and password,
 * run one batch at a time, read its answer, and stop.
 *
 * What this server can and cannot be made to promise about reading:
 * SQL Server has no "this session may only read" switch, and one batch of
 * text may hold several statements, so the server cannot be made to refuse
 * a change the way PostgreSQL and MySQL are. What is done instead:
 *  - the statement classifier refuses anything that is not a single read
 *    before it is sent (that is the layer that prevents);
 *  - a read runs inside a transaction of the app's own that is always
 *    rolled back, so a change that slipped past would be undone, unless
 *    the text ended that transaction itself, which is noticed afterwards
 *    and reported, not prevented;
 *  - the row limit is given to the server (SET ROWCOUNT), and a statement
 *    over the time limit is stopped with the protocol's attention signal.
 * The one thing that holds whatever else goes wrong is a login that may
 * only read, which is why the set-up page asks for one.
 *
 * NOT BUILT: Windows (integrated) sign-in, Microsoft Entra ID (Azure AD)
 * sign-in, the newer "strict" encryption of TDS 8, being sent on to another
 * server (as Azure SQL's gateways do), and named instances found through
 * the browser service (give the instance's port instead).
 *
 * Tested against a scripted server and a real SQL Server 2022 on Linux.
 * NOT VERIFIED against Azure SQL or SQL Server on Windows.
 */

const PKT_SQL_BATCH = 0x01;
const PKT_RESPONSE = 0x04;
const PKT_ATTENTION = 0x06;
const PKT_LOGIN7 = 0x10;
const PKT_PRELOGIN = 0x12;
const STATUS_EOM = 0x01;

const ENCRYPT_ON = 1;
const ENCRYPT_NOT_SUP = 2;
const ENCRYPT_REQ = 3;

const TDS_74 = 0x74000004;
const DEFAULT_PACKET_SIZE = 4096;
const NOT_MSSQL = 'The server did not answer like a Microsoft SQL Server database.';
/** How long the server is given to say it has stopped, before the connection is cut. */
const ATTENTION_GRACE_MS = 3000;
/** How much of one very long value is kept. The rest is counted and skipped, never held in memory. */
const LONG_VALUE_KEEP_BYTES = (MAX_CELL_CHARS + 1) * 4;

export interface MssqlDriverOptions {
  /** Extra certificate authorities to trust, beyond the system's own. Used by tests. */
  ca?: string | string[];
  connectTimeoutMs?: number;
  attentionGraceMs?: number;
  /** Resolves a host name. Tests replace it. */
  lookup?: HostLookup;
  /**
   * Sends each statement as it is, with no transaction of the app's around it. Only the tests' own set-up uses
   * this (creating a database cannot be done inside a transaction); the app never sets it.
   */
  unwrapped?: boolean;
}

const ucs2 = (text: string): Buffer => Buffer.from(text, 'utf16le');

function packets(type: number, data: Buffer, packetSize: number): Buffer {
  const room = packetSize - 8;
  const parts: Buffer[] = [];
  let at = 0;
  let id = 1;
  do {
    const length = Math.min(room, data.length - at);
    const head = Buffer.alloc(8);
    head[0] = type;
    head[1] = at + length >= data.length ? STATUS_EOM : 0;
    head.writeUInt16BE(length + 8, 2);
    head[6] = id & 0xff;
    id += 1;
    parts.push(head, data.subarray(at, at + length));
    at += length;
  } while (at < data.length);
  return Buffer.concat(parts);
}

/**
 * SQL Server starts encryption inside its own packets: until the handshake
 * is done, every piece of it travels wrapped as a "pre-login" packet. This
 * sits between the socket and the encryption layer, wraps and unwraps while
 * the handshake runs, and passes bytes straight through once told to.
 */
export class TdsHandshakeWrap extends Duplex {
  private through = false;
  private held: Buffer = Buffer.alloc(0);

  constructor(private readonly raw: Duplex) {
    super();
    raw.on('data', (chunk: Buffer) => this.onRaw(chunk));
    raw.on('end', () => this.push(null));
    raw.on('close', () => this.destroy());
    raw.on('error', (err: Error) => this.destroy(err));
  }

  private onRaw(chunk: Buffer): void {
    if (this.through) {
      this.push(chunk);
      return;
    }
    this.held = this.held.length === 0 ? chunk : Buffer.concat([this.held, chunk]);
    // An encryption record that arrives bare (their first byte is 20 to 23, which no packet of this protocol
    // starts with) means the other side has finished the handshake and stopped wrapping. So do we.
    const lead = this.held[0] as number;
    if (lead >= 0x14 && lead <= 0x17) {
      this.passThrough();
      return;
    }
    while (this.held.length >= 8) {
      const length = this.held.readUInt16BE(2);
      if (length < 8) {
        this.destroy(new Error('not a TDS packet'));
        return;
      }
      if (this.held.length < length) return;
      this.push(this.held.subarray(8, length));
      this.held = this.held.subarray(length);
    }
  }

  /** The handshake is over: from here on bytes pass unchanged in both directions. */
  passThrough(): void {
    this.through = true;
    if (this.held.length > 0) {
      this.push(this.held);
      this.held = Buffer.alloc(0);
    }
  }

  override _read(): void {
    /* data is pushed as it arrives */
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.raw.destroyed) {
      done(new Error('closed'));
      return;
    }
    this.raw.write(this.through ? chunk : packets(PKT_PRELOGIN, chunk, DEFAULT_PACKET_SIZE), done);
  }

  override _final(done: (error?: Error | null) => void): void {
    this.raw.end(() => done());
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.raw.destroy();
    done(error);
  }
}

/** What the server's error number means for the person waiting, in plain words. The server's own sentence travels beside it. */
export function mssqlFailure(number: number, said: string): DbError {
  switch (number) {
    case 18456:
    case 18452:
    case 18470:
    case 18486:
    case 18487:
    case 18488:
      return new DbError('auth', 'The database did not accept the user name or password.', said);
    case 4060:
    case 4064:
    case 911:
      return new DbError('config', 'There is no database with that name on the server, or this login may not open it.', said);
    case 229:
    case 230:
    case 262:
    case 297:
    case 300:
    case 916:
    case 3704:
    case 15247:
      return new DbError('permission', 'This database login is not allowed to do that.', said);
    case 3906:
    case 3908:
    case 978:
      return new DbError('read-only', 'The database refused the statement: this connection can only read.', said);
    case 1222:
      return new DbError('timeout', 'The statement was stopped: it ran longer than the time limit.', said);
    case 17142:
    case 17809:
    case 18401:
    case 10928:
    case 10929:
    case 40501:
    case 40613:
      return new DbError('unavailable', 'The database server is not taking connections right now.', said);
    case 208:
    case 3701:
      return new DbError('statement', 'The statement names a table that does not exist.', said);
    case 207:
      return new DbError('statement', 'The statement names a column that does not exist.', said);
    case 102:
    case 105:
    case 156:
    case 170:
    case 319:
      return new DbError('statement', 'The database could not understand the statement.', said);
    case 515:
    case 547:
    case 2601:
    case 2627:
      return new DbError('statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).', said);
    default:
      return new DbError('statement', 'The database could not run the statement.', said);
  }
}

/** Reads the server's answer: packets joined into one stream of bytes that tokens are read from. */
class TdsWire extends ByteReader {
  packetSize = DEFAULT_PACKET_SIZE;
  private data: Buffer = Buffer.alloc(0);
  private at = 0;
  private last = true;
  private first = true;

  sendMessage(type: number, data: Buffer): void {
    this.write(packets(type, data, this.packetSize));
  }

  /** Forget what is left of the last answer and read a new one. */
  beginResponse(): void {
    this.data = Buffer.alloc(0);
    this.at = 0;
    this.last = false;
  }

  private broken(): DbError {
    const err = new DbError('protocol', NOT_MSSQL);
    this.fail(err);
    return err;
  }

  private async pull(): Promise<void> {
    if (this.last) throw this.broken();
    const head = await this.take(8);
    const length = head.readUInt16BE(2);
    // The very first packet has to be a server answer. Anything else is not this protocol (a web server's "HTTP", say).
    if (length < 8 || (this.first && head[0] !== PKT_RESPONSE)) throw this.broken();
    this.first = false;
    const body = await this.take(length - 8);
    this.data = this.at >= this.data.length ? body : Buffer.concat([this.data.subarray(this.at), body]);
    this.at = 0;
    if (((head[1] as number) & STATUS_EOM) !== 0) this.last = true;
  }

  /** Whether the answer has anything left to read. */
  async more(): Promise<boolean> {
    while (this.at >= this.data.length) {
      if (this.last) return false;
      await this.pull();
    }
    return true;
  }

  private async fill(count: number): Promise<void> {
    while (this.data.length - this.at < count) await this.pull();
  }

  async u8(): Promise<number> {
    if (this.data.length - this.at < 1) await this.fill(1);
    return this.data[this.at++] as number;
  }
  async u16(): Promise<number> {
    if (this.data.length - this.at < 2) await this.fill(2);
    const value = this.data.readUInt16LE(this.at);
    this.at += 2;
    return value;
  }
  async u32(): Promise<number> {
    if (this.data.length - this.at < 4) await this.fill(4);
    const value = this.data.readUInt32LE(this.at);
    this.at += 4;
    return value;
  }
  async u64(): Promise<bigint> {
    if (this.data.length - this.at < 8) await this.fill(8);
    const value = this.data.readBigUInt64LE(this.at);
    this.at += 8;
    return value;
  }
  async bytes(count: number): Promise<Buffer> {
    if (this.data.length - this.at < count) await this.fill(count);
    const out = this.data.subarray(this.at, this.at + count);
    this.at += count;
    return out;
  }
  /** Passes over `count` bytes without ever holding them all. */
  async skip(count: number): Promise<void> {
    let left = count;
    while (left > 0) {
      if (this.at >= this.data.length) await this.pull();
      const step = Math.min(left, this.data.length - this.at);
      this.at += step;
      left -= step;
    }
  }
  /** Text with its length in characters in one byte. */
  async bVarchar(): Promise<string> {
    return (await this.bytes((await this.u8()) * 2)).toString('utf16le');
  }
  /** Text with its length in characters in two bytes. */
  async usVarchar(): Promise<string> {
    return (await this.bytes((await this.u16()) * 2)).toString('utf16le');
  }
}

// ---------------------------------------------------------------------------
// Column types and their values
// ---------------------------------------------------------------------------

const T = {
  NULL: 0x1f,
  INT1: 0x30,
  BIT: 0x32,
  INT2: 0x34,
  INT4: 0x38,
  DATETIM4: 0x3a,
  FLT4: 0x3b,
  MONEY: 0x3c,
  DATETIME: 0x3d,
  FLT8: 0x3e,
  MONEY4: 0x7a,
  INT8: 0x7f,
  GUID: 0x24,
  INTN: 0x26,
  DECIMAL: 0x37,
  NUMERIC: 0x3f,
  BITN: 0x68,
  DECIMALN: 0x6a,
  NUMERICN: 0x6c,
  FLTN: 0x6d,
  MONEYN: 0x6e,
  DATETIMN: 0x6f,
  DATEN: 0x28,
  TIMEN: 0x29,
  DATETIME2N: 0x2a,
  DATETIMEOFFSETN: 0x2b,
  CHAR: 0x2f,
  VARCHAR: 0x27,
  BINARY: 0x2d,
  VARBINARY: 0x25,
  BIGVARBINARY: 0xa5,
  BIGVARCHAR: 0xa7,
  BIGBINARY: 0xad,
  BIGCHAR: 0xaf,
  NVARCHAR: 0xe7,
  NCHAR: 0xef,
  XML: 0xf1,
  UDT: 0xf0,
  TEXT: 0x23,
  IMAGE: 0x22,
  NTEXT: 0x63,
  VARIANT: 0x62,
} as const;

const FIXED_SIZE: Readonly<Record<number, number>> = {
  [T.NULL]: 0,
  [T.INT1]: 1,
  [T.BIT]: 1,
  [T.INT2]: 2,
  [T.INT4]: 4,
  [T.DATETIM4]: 4,
  [T.FLT4]: 4,
  [T.MONEY]: 8,
  [T.DATETIME]: 8,
  [T.FLT8]: 8,
  [T.MONEY4]: 4,
  [T.INT8]: 8,
};

type Shape = 'fixed' | 'byte' | 'short' | 'plp' | 'pointer' | 'variant';
type Family = 'int' | 'bit' | 'float' | 'money' | 'datetime' | 'guid' | 'decimal' | 'date' | 'time' | 'datetime2' | 'datetimeoffset' | 'chars' | 'wide' | 'binary' | 'null';

interface ColumnType {
  type: number;
  shape: Shape;
  family: Family;
  scale: number;
  /** For text that is not Unicode: how its bytes are to be read. */
  encoding: string;
}

interface TdsColumn extends ColumnType {
  name: string;
}

/** The Windows code page of a language, by the low bits of its locale number. Western European where not listed. */
const CODE_PAGES: Readonly<Record<number, string>> = {
  0x01: 'windows-1256', // Arabic
  0x04: 'gbk', // Chinese (the traditional-script locales are told apart below)
  0x05: 'windows-1250', // Czech
  0x08: 'windows-1253', // Greek
  0x0d: 'windows-1255', // Hebrew
  0x0e: 'windows-1250', // Hungarian
  0x11: 'shift_jis', // Japanese
  0x12: 'euc-kr', // Korean
  0x15: 'windows-1250', // Polish
  0x18: 'windows-1250', // Romanian
  0x19: 'windows-1251', // Russian
  0x1a: 'windows-1250', // Croatian, Serbian (Latin)
  0x1b: 'windows-1250', // Slovak
  0x1e: 'windows-874', // Thai
  0x1f: 'windows-1254', // Turkish
  0x22: 'windows-1251', // Ukrainian
  0x23: 'windows-1251', // Belarusian
  0x24: 'windows-1250', // Slovenian
  0x25: 'windows-1257', // Estonian
  0x26: 'windows-1257', // Latvian
  0x27: 'windows-1257', // Lithuanian
  0x29: 'windows-1256', // Persian
  0x2a: 'windows-1258', // Vietnamese
  0x02: 'windows-1251', // Bulgarian
};

function encodingOf(collation: Buffer): string {
  const info = collation.readUInt32LE(0);
  if ((info & 0x04000000) !== 0) return 'utf-8';
  const lcid = info & 0xfffff;
  if (lcid === 0x0404 || lcid === 0x0c04 || lcid === 0x1404) return 'big5';
  return CODE_PAGES[lcid & 0x3ff] ?? 'windows-1252';
}

const decoders = new Map<string, TextDecoder | null>();
function decodeChars(bytes: Buffer, encoding: string): string {
  if (encoding === 'utf-8') return bytes.toString('utf8');
  let decoder = decoders.get(encoding);
  if (decoder === undefined) {
    try {
      decoder = new TextDecoder(encoding);
    } catch {
      decoder = null;
    }
    decoders.set(encoding, decoder);
  }
  return decoder === null ? bytes.toString('latin1') : decoder.decode(bytes);
}

const pad = (value: number | bigint, width: number): string => String(value).padStart(width, '0');

function dateText(daysFromYearOne: number): string {
  const start = new Date(Date.UTC(2000, 0, 1));
  start.setUTCFullYear(1, 0, 1);
  return new Date(start.getTime() + daysFromYearOne * 86_400_000).toISOString().slice(0, 10);
}

/** A time of day counted in units of 10^-scale seconds. */
function timeText(units: bigint, scale: number): string {
  const perSecond = 10n ** BigInt(scale);
  const seconds = units / perSecond;
  const fraction = units % perSecond;
  return `${pad(seconds / 3600n, 2)}:${pad((seconds / 60n) % 60n, 2)}:${pad(seconds % 60n, 2)}${scale > 0 ? `.${pad(fraction, scale)}` : ''}`;
}

const uintLE = (bytes: Buffer): bigint => {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i] as number);
  return value;
};

function scaled(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  return `${negative ? '-' : ''}${whole}${scale > 0 ? `.${digits.slice(digits.length - scale)}` : ''}`;
}

/** One value's bytes, by its type, as something that can be shown. */
function decode(column: ColumnType, raw: Buffer): unknown {
  switch (column.family) {
    case 'null':
      return null;
    case 'int': {
      if (raw.length === 1) return raw[0] as number;
      if (raw.length === 2) return raw.readInt16LE(0);
      if (raw.length === 4) return raw.readInt32LE(0);
      const big = raw.readBigInt64LE(0);
      return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString();
    }
    case 'bit':
      return raw[0] !== 0;
    case 'float':
      return raw.length === 4 ? Number(raw.readFloatLE(0).toPrecision(7)) : raw.readDoubleLE(0);
    case 'money':
      return raw.length === 4 ? scaled(BigInt(raw.readInt32LE(0)), 4) : scaled((BigInt(raw.readInt32LE(0)) << 32n) | BigInt(raw.readUInt32LE(4)), 4);
    case 'datetime': {
      const base = Date.UTC(1900, 0, 1);
      if (raw.length === 4) {
        const at = new Date(base + raw.readUInt16LE(0) * 86_400_000 + raw.readUInt16LE(2) * 60_000);
        return at.toISOString().slice(0, 19).replace('T', ' ');
      }
      const at = new Date(base + raw.readInt32LE(0) * 86_400_000 + Math.round((raw.readUInt32LE(4) * 10) / 3));
      return at.toISOString().slice(0, 23).replace('T', ' ');
    }
    case 'guid': {
      const hex = (from: number, to: number, reverse: boolean): string => {
        const part = Buffer.from(raw.subarray(from, to));
        return (reverse ? part.reverse() : part).toString('hex').toUpperCase();
      };
      return `${hex(0, 4, true)}-${hex(4, 6, true)}-${hex(6, 8, true)}-${hex(8, 10, false)}-${hex(10, 16, false)}`;
    }
    case 'decimal': {
      const magnitude = uintLE(raw.subarray(1));
      return scaled(raw[0] === 0 ? -magnitude : magnitude, column.scale);
    }
    case 'date':
      return dateText(raw.readUIntLE(0, 3));
    case 'time':
      return timeText(uintLE(raw), column.scale);
    case 'datetime2': {
      const split = raw.length - 3;
      return `${dateText(raw.readUIntLE(split, 3))} ${timeText(uintLE(raw.subarray(0, split)), column.scale)}`;
    }
    case 'datetimeoffset': {
      // Stored as the moment in UTC plus how far the clock that wrote it was from UTC; shown as that clock read.
      const split = raw.length - 5;
      const offset = raw.readInt16LE(split + 3);
      const perDay = 86_400n * 10n ** BigInt(column.scale);
      let units = uintLE(raw.subarray(0, split)) + BigInt(offset) * 60n * 10n ** BigInt(column.scale);
      let days = raw.readUIntLE(split, 3);
      if (units < 0n) {
        units += perDay;
        days -= 1;
      } else if (units >= perDay) {
        units -= perDay;
        days += 1;
      }
      const sign = offset < 0 ? '-' : '+';
      const away = Math.abs(offset);
      return `${dateText(days)} ${timeText(units, column.scale)} ${sign}${pad(Math.floor(away / 60), 2)}:${pad(away % 60, 2)}`;
    }
    case 'chars':
      return plainValue(decodeChars(raw, column.encoding));
    case 'wide':
      return plainValue(raw.toString('utf16le'));
    case 'binary':
      return `[binary data, ${raw.length} bytes]`;
  }
}

const typed = (type: number, shape: Shape, family: Family, scale = 0, encoding = 'windows-1252'): ColumnType => ({ type, shape, family, scale, encoding });

/** A value of "any type" carries its own type in front of it. */
function decodeVariant(raw: Buffer): unknown {
  if (raw.length < 2) return null;
  const base = raw[0] as number;
  const propBytes = raw[1] as number;
  const props = raw.subarray(2, 2 + propBytes);
  const data = raw.subarray(2 + propBytes);
  switch (base) {
    case T.INT1:
    case T.INT2:
    case T.INT4:
    case T.INT8:
      return decode(typed(base, 'fixed', 'int'), data);
    case T.BIT:
      return decode(typed(base, 'fixed', 'bit'), data);
    case T.FLT4:
    case T.FLT8:
      return decode(typed(base, 'fixed', 'float'), data);
    case T.MONEY:
    case T.MONEY4:
      return decode(typed(base, 'fixed', 'money'), data);
    case T.DATETIME:
    case T.DATETIM4:
      return decode(typed(base, 'fixed', 'datetime'), data);
    case T.GUID:
      return decode(typed(base, 'byte', 'guid'), data);
    case T.DECIMALN:
    case T.NUMERICN:
      return decode(typed(base, 'byte', 'decimal', props[1] ?? 0), data);
    case T.DATEN:
      return decode(typed(base, 'byte', 'date'), data);
    case T.TIMEN:
      return decode(typed(base, 'byte', 'time', props[0] ?? 7), data);
    case T.DATETIME2N:
      return decode(typed(base, 'byte', 'datetime2', props[0] ?? 7), data);
    case T.DATETIMEOFFSETN:
      return decode(typed(base, 'byte', 'datetimeoffset', props[0] ?? 7), data);
    case T.BIGVARCHAR:
    case T.BIGCHAR:
      return decode(typed(base, 'short', 'chars', 0, props.length >= 5 ? encodingOf(props) : 'windows-1252'), data);
    case T.NVARCHAR:
    case T.NCHAR:
      return decode(typed(base, 'short', 'wide'), data);
    default:
      return `[binary data, ${data.length} bytes]`;
  }
}

/** Reads how one column's values are laid out, as the server describes it ahead of the rows. */
async function readTypeInfo(wire: TdsWire): Promise<ColumnType> {
  const type = await wire.u8();
  if (type in FIXED_SIZE) {
    const family: Family =
      type === T.NULL ? 'null' : type === T.BIT ? 'bit' : type === T.FLT4 || type === T.FLT8 ? 'float' : type === T.MONEY || type === T.MONEY4 ? 'money' : type === T.DATETIME || type === T.DATETIM4 ? 'datetime' : 'int';
    return typed(type, 'fixed', family);
  }
  switch (type) {
    case T.GUID:
      await wire.u8();
      return typed(type, 'byte', 'guid');
    case T.INTN:
      await wire.u8();
      return typed(type, 'byte', 'int');
    case T.BITN:
      await wire.u8();
      return typed(type, 'byte', 'bit');
    case T.FLTN:
      await wire.u8();
      return typed(type, 'byte', 'float');
    case T.MONEYN:
      await wire.u8();
      return typed(type, 'byte', 'money');
    case T.DATETIMN:
      await wire.u8();
      return typed(type, 'byte', 'datetime');
    case T.DECIMAL:
    case T.NUMERIC:
    case T.DECIMALN:
    case T.NUMERICN: {
      await wire.u8();
      await wire.u8();
      return typed(type, 'byte', 'decimal', await wire.u8());
    }
    case T.DATEN:
      return typed(type, 'byte', 'date');
    case T.TIMEN:
      return typed(type, 'byte', 'time', await wire.u8());
    case T.DATETIME2N:
      return typed(type, 'byte', 'datetime2', await wire.u8());
    case T.DATETIMEOFFSETN:
      return typed(type, 'byte', 'datetimeoffset', await wire.u8());
    case T.CHAR:
    case T.VARCHAR:
      await wire.u8();
      return typed(type, 'byte', 'chars');
    case T.BINARY:
    case T.VARBINARY:
      await wire.u8();
      return typed(type, 'byte', 'binary');
    case T.BIGVARBINARY:
    case T.BIGBINARY: {
      const max = await wire.u16();
      return typed(type, max === 0xffff ? 'plp' : 'short', 'binary');
    }
    case T.BIGVARCHAR:
    case T.BIGCHAR: {
      const max = await wire.u16();
      return typed(type, max === 0xffff ? 'plp' : 'short', 'chars', 0, encodingOf(await wire.bytes(5)));
    }
    case T.NVARCHAR:
    case T.NCHAR: {
      const max = await wire.u16();
      await wire.bytes(5);
      return typed(type, max === 0xffff ? 'plp' : 'short', 'wide');
    }
    case T.XML: {
      if ((await wire.u8()) !== 0) {
        await wire.bVarchar();
        await wire.bVarchar();
        await wire.usVarchar();
      }
      return typed(type, 'plp', 'wide');
    }
    case T.UDT: {
      await wire.u16();
      await wire.bVarchar();
      await wire.bVarchar();
      await wire.bVarchar();
      await wire.usVarchar();
      return typed(type, 'plp', 'binary');
    }
    case T.TEXT:
    case T.NTEXT:
    case T.IMAGE: {
      await wire.u32();
      const encoding = type === T.IMAGE ? 'windows-1252' : encodingOf(await wire.bytes(5));
      // The name of the table the column came from, in parts.
      const parts = await wire.u8();
      for (let i = 0; i < parts; i += 1) await wire.usVarchar();
      return typed(type, 'pointer', type === T.TEXT ? 'chars' : type === T.NTEXT ? 'wide' : 'binary', 0, encoding);
    }
    case T.VARIANT:
      await wire.u32();
      return typed(type, 'variant', 'binary');
    default: {
      const err = new DbError('protocol', 'The database sent a kind of value this app does not know how to read.');
      wire.fail(err);
      throw err;
    }
  }
}

/** A long value: its first bytes, and how long it really was. */
function longValue(column: ColumnType, head: Buffer, total: number): unknown {
  if (column.family === 'binary') return `[binary data, ${total} bytes]`;
  if (total <= head.length) return decode(column, head);
  const wide = column.family === 'wide';
  const shown = (wide ? head.subarray(0, head.length - (head.length % 2)).toString('utf16le') : decodeChars(head, column.encoding)).slice(0, MAX_CELL_CHARS);
  const whole = wide ? Math.floor(total / 2) : total;
  return `${shown}… [${Math.max(1, whole - shown.length)} more characters]`;
}

/** Reads `total` bytes, keeping only the first few thousand. */
async function readLong(wire: TdsWire, total: number): Promise<Buffer> {
  const keep = Math.min(total, LONG_VALUE_KEEP_BYTES);
  const head = Buffer.from(await wire.bytes(keep));
  await wire.skip(total - keep);
  return head;
}

async function readValue(wire: TdsWire, column: ColumnType): Promise<unknown> {
  switch (column.shape) {
    case 'fixed':
      return decode(column, await wire.bytes(FIXED_SIZE[column.type] ?? 0));
    case 'byte': {
      const length = await wire.u8();
      return length === 0 ? null : decode(column, await wire.bytes(length));
    }
    case 'short': {
      const length = await wire.u16();
      return length === 0xffff ? null : decode(column, await wire.bytes(length));
    }
    case 'plp': {
      const stated = await wire.u64();
      if (stated === 0xffffffffffffffffn) return null;
      const kept: Buffer[] = [];
      let keptBytes = 0;
      let total = 0;
      for (;;) {
        const chunk = await wire.u32();
        if (chunk === 0) break;
        const take = Math.min(chunk, LONG_VALUE_KEEP_BYTES - keptBytes);
        if (take > 0) {
          kept.push(Buffer.from(await wire.bytes(take)));
          keptBytes += take;
        }
        await wire.skip(chunk - take);
        total += chunk;
      }
      return longValue(column, Buffer.concat(kept), total);
    }
    case 'pointer': {
      const pointer = await wire.u8();
      if (pointer === 0) return null;
      await wire.skip(pointer + 8);
      const total = await wire.u32();
      return longValue(column, await readLong(wire, total), total);
    }
    case 'variant': {
      const total = await wire.u32();
      if (total === 0) return null;
      if (total > 8100) {
        await wire.skip(total);
        return `[binary data, ${total} bytes]`;
      }
      return decodeVariant(await wire.bytes(total));
    }
  }
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

function preloginRequest(encryption: number): Buffer {
  const options: [number, Buffer][] = [
    [0x00, Buffer.from([0, 0, 0, 1, 0, 0])], // version
    [0x01, Buffer.from([encryption])],
    [0x02, Buffer.from([0])], // instance name: none
    [0x03, Buffer.alloc(4)], // thread id
    [0x04, Buffer.from([0])], // several requests at once: no
  ];
  const head = Buffer.alloc(options.length * 5 + 1);
  let offset = head.length;
  options.forEach(([token, value], index) => {
    head[index * 5] = token;
    head.writeUInt16BE(offset, index * 5 + 1);
    head.writeUInt16BE(value.length, index * 5 + 3);
    offset += value.length;
  });
  head[head.length - 1] = 0xff;
  return Buffer.concat([head, ...options.map(([, value]) => value)]);
}

/** What the server said about encryption in its pre-login answer. */
function preloginEncryption(body: Buffer): number {
  for (let at = 0; at + 5 <= body.length && body[at] !== 0xff; at += 5) {
    if (body[at] === 0x01) {
      const offset = body.readUInt16BE(at + 1);
      if (offset >= body.length) break;
      return body[offset] as number;
    }
  }
  return ENCRYPT_NOT_SUP;
}

/** The password as the sign-in message carries it: scrambled, not protected. Encryption is what protects it. */
export function scramblePassword(password: string): Buffer {
  const bytes = ucs2(password);
  for (let i = 0; i < bytes.length; i += 1) {
    const value = bytes[i] as number;
    bytes[i] = (((value << 4) & 0xf0) | (value >> 4)) ^ 0xa5;
  }
  return bytes;
}

function login7(user: string, password: string, database: string, server: string): Buffer {
  const FIXED = 94;
  const fields: Buffer[] = [
    ucs2('waivebot'), // the name of this computer is not the server's business
    ucs2(user),
    scramblePassword(password),
    ucs2('waivebot'),
    ucs2(server),
    Buffer.alloc(0),
    ucs2('waivebot'),
    Buffer.alloc(0),
    ucs2(database),
  ];
  const head = Buffer.alloc(FIXED);
  head.writeUInt32LE(TDS_74, 4);
  head.writeUInt32LE(DEFAULT_PACKET_SIZE, 8);
  head.writeUInt32LE(1, 12); // client program version
  head[24] = 0xe0; // use the named database or fail; warn on language change
  head[25] = 0x03; // fail on a wrong language; standard (ANSI) session settings
  head[26] = 0x00;
  head[27] = 0x08; // the client can cope with collations it does not know
  let offset = FIXED;
  let at = 36;
  fields.forEach((field, index) => {
    head.writeUInt16LE(offset, at);
    head.writeUInt16LE(index === 2 ? field.length / 2 : field.length / 2, at + 2);
    offset += field.length;
    at += 4;
  });
  at += 6; // client id
  for (let i = 0; i < 3; i += 1) {
    // Windows sign-in data, a database file to attach, a new password: none of them.
    head.writeUInt16LE(offset, at);
    at += 4;
  }
  const all = Buffer.concat([head, ...fields]);
  all.writeUInt32LE(all.length, 0);
  return all;
}

interface RunOutcome {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  affected?: number;
  /** How many statements the server completed in this batch. */
  completed: number;
}

const ZERO_DESCRIPTOR = Buffer.alloc(8);

export function createMssqlDriver(options: MssqlDriverOptions = {}): DatabaseDriver {
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const attentionGraceMs = options.attentionGraceMs ?? ATTENTION_GRACE_MS;
  const lookup = options.lookup ?? ((host: string) => dnsLookup(host, { all: true }));

  return {
    async connect(connector, credential, opts): Promise<DbSession> {
      const host = connector.host;
      const user = connector.username;
      const database = connector.database;
      if (host === undefined || user === undefined || database === undefined) {
        throw new DbError('config', 'This connection is missing its server address, database name or user name.');
      }
      const port = connector.port ?? defaultDbPort('mssql');
      if (opts.signal.aborted) throw new DbError('cancelled', 'Stopped before connecting.');

      // Where the bytes really go. Through a tunnel the stream is already open and encrypted as far as the SSH server.
      let dialHost = host;
      if (opts.stream === undefined && connector.tls === 'off') dialHost = await privateAddressOf(host, lookup);
      const raw: Duplex = opts.stream ?? (await dial(dialHost, port, connectTimeoutMs));

      let live: Duplex = raw;
      const wire = new TdsWire(raw);
      let closed = false;
      /** The server's name for the open transaction; every batch has to carry it. All zeros when there is none. */
      let transaction: Buffer = ZERO_DESCRIPTOR;
      let sentElsewhere = false;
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

      /**
       * Reads one whole answer. Rows are kept up to `maxRows`; the first error is kept and thrown by the caller
       * once the answer has been read to its end, so the conversation stays in step.
       */
      const readResponse = async (maxRows: number, onOverflow: (() => void) | null): Promise<{ outcome: RunOutcome; failure: DbError | null; attentionAcknowledged: boolean; signedIn: boolean }> => {
        const outcome: RunOutcome = { columns: [], rows: [], truncated: false, completed: 0 };
        let failure: DbError | null = null;
        let acknowledged = false;
        let signedIn = false;
        let columns: TdsColumn[] = [];
        let resultSets = 0;
        let extra = 0;
        wire.beginResponse();
        while (await wire.more()) {
          const token = await wire.u8();
          if (token === 0x81) {
            const count = await wire.u16();
            if (count === 0xffff) continue;
            columns = [];
            for (let i = 0; i < count; i += 1) {
              await wire.u32();
              await wire.u16();
              const type = await readTypeInfo(wire);
              columns.push({ ...type, name: await wire.bVarchar() });
            }
            resultSets += 1;
            if (resultSets === 1) outcome.columns = columns.map((column) => column.name);
          } else if (token === 0xd1 || token === 0xd2) {
            let absent: Buffer | null = null;
            if (token === 0xd2) absent = Buffer.from(await wire.bytes(Math.ceil(columns.length / 8)));
            const row: unknown[] = [];
            for (let i = 0; i < columns.length; i += 1) {
              if (absent !== null && (((absent[i >> 3] as number) >> (i & 7)) & 1) === 1) row.push(null);
              else row.push(await readValue(wire, columns[i] as TdsColumn));
            }
            if (resultSets > 1) continue;
            if (outcome.rows.length < maxRows) outcome.rows.push(row);
            else {
              // One row past the limit is all it takes to know there is more.
              outcome.truncated = true;
              extra += 1;
              if (extra === 2) onOverflow?.();
            }
          } else if (token === 0xfd || token === 0xfe || token === 0xff) {
            const status = await wire.u16();
            await wire.u16();
            const count = await wire.u64();
            if ((status & 0x20) !== 0) acknowledged = true;
            if (token !== 0xff) {
              outcome.completed += 1;
              if ((status & 0x10) !== 0 && count <= BigInt(Number.MAX_SAFE_INTEGER)) outcome.affected = Number(count);
            }
          } else if (token === 0xaa || token === 0xab) {
            const length = await wire.u16();
            const body = await wire.bytes(length);
            if (token === 0xaa && failure === null && length >= 8) {
              const chars = body.readUInt16LE(6);
              failure = mssqlFailure(body.readUInt32LE(0), body.toString('utf16le', 8, Math.min(body.length, 8 + chars * 2)));
            }
          } else if (token === 0xe3) {
            const length = await wire.u16();
            const body = await wire.bytes(length);
            const kind = body[0];
            if (kind === 8 || kind === 11) {
              const size = body[1] ?? 0;
              transaction = size === 8 && body.length >= 10 ? Buffer.from(body.subarray(2, 10)) : ZERO_DESCRIPTOR;
            } else if (kind === 9 || kind === 10 || kind === 12 || kind === 17) transaction = ZERO_DESCRIPTOR;
            else if (kind === 4) {
              const size = Number(body.toString('utf16le', 2, 2 + (body[1] ?? 0) * 2));
              if (Number.isInteger(size) && size >= 512 && size <= 32_767) wire.packetSize = size;
            } else if (kind === 20) sentElsewhere = true;
          } else if (token === 0xad) {
            await wire.skip(await wire.u16());
            signedIn = true;
          } else if (token === 0x79) {
            await wire.skip(4);
          } else if (token === 0xa9 || token === 0xa4 || token === 0xa5) {
            await wire.skip(await wire.u16());
          } else if (token === 0xe4 || token === 0xee) {
            await wire.skip(await wire.u32());
          } else if (token === 0xae) {
            // Acknowledged features: a list that ends at 0xFF.
            for (;;) {
              const feature = await wire.u8();
              if (feature === 0xff) break;
              await wire.skip(await wire.u32());
            }
          } else {
            const err = new DbError('protocol', NOT_MSSQL);
            wire.fail(err);
            throw err;
          }
        }
        return { outcome, failure, attentionAcknowledged: acknowledged, signedIn };
      };

      // The whole sign-in shares one deadline, so a server that accepts the connection and then says nothing cannot hold a call open.
      const signInTimer = setTimeout(() => {
        wire.fail(new DbError('timeout', 'The database server did not finish signing in. It may be overloaded, or this may not be a Microsoft SQL Server.'));
        destroy();
      }, connectTimeoutMs);

      try {
        const wantEncryption = connector.tls === 'verify';
        wire.sendMessage(PKT_PRELOGIN, preloginRequest(wantEncryption ? ENCRYPT_ON : ENCRYPT_NOT_SUP));
        wire.beginResponse();
        const parts: Buffer[] = [];
        while (await wire.more()) parts.push(Buffer.from(await wire.bytes(1)));
        const serverEncryption = preloginEncryption(Buffer.concat(parts));

        if (wantEncryption) {
          if (serverEncryption !== ENCRYPT_ON && serverEncryption !== ENCRYPT_REQ) {
            throw new DbError('tls', 'The database server does not offer an encrypted connection, so nothing was sent. Switch encryption on at the server, or reach it through a secure tunnel.');
          }
          // Anything that arrived with the answer was sent before encryption began, and could have been put there by someone in between.
          if (wire.pending > 0) throw new DbError('tls', 'The connection was stopped: the server sent data before encryption started.');
          wire.detach();
          const wrap = new TdsHandshakeWrap(raw);
          wrap.on('error', () => undefined);
          const encryptedStream = await secure(wrap, { host, ca: options.ca, pin: connector.tlsPinnedCertSha256, maxVersion: 'TLSv1.2' });
          wrap.passThrough();
          live = encryptedStream;
          wire.attach(encryptedStream);
        } else if (serverEncryption === ENCRYPT_REQ) {
          throw new DbError('tls', 'The database server only accepts encrypted connections, and this connection is set to "no encryption". Switch encryption on for this connection.');
        }

        const password = credential.dbPassword;
        if (password === undefined || password === '') throw new DbError('auth', 'The database asked for a password, and none has been saved for this connection.');
        wire.sendMessage(PKT_LOGIN7, login7(user, password, database, host));
        const answer = await readResponse(0, null);
        if (answer.failure !== null) {
          // A refusal at the door is never about a statement: it is a sign-in that did not happen.
          throw answer.failure.outage ? answer.failure : new DbError('unavailable', 'The database server did not let this login in.', answer.failure.serverText);
        }
        if (sentElsewhere) throw new DbError('unavailable', 'The database server asked the app to connect to a different server instead, which this app does not do. Use that server’s own address.');
        if (!answer.signedIn) throw new DbError('protocol', NOT_MSSQL);
      } catch (err) {
        clearTimeout(signInTimer);
        opts.signal.removeEventListener('abort', onAbort);
        destroy();
        throw err;
      }
      clearTimeout(signInTimer);

      /**
       * Sends one batch and reads to the end of its answer. Past the time limit the server is told to stop
       * (the attention signal) and given a moment to say that it has; only if it does not is the line cut.
       */
      const run = async (sql: string, maxRows: number, timeoutMs: number | null, overflow: 'stop' | 'drain' = 'drain'): Promise<RunOutcome> => {
        if (closed) throw new DbError('unreachable', 'The connection to the database is closed.');
        let attention = false;
        let timedOut = false;
        let hard: ReturnType<typeof setTimeout> | null = null;
        const stopServer = (): void => {
          if (attention || closed) return;
          attention = true;
          wire.sendMessage(PKT_ATTENTION, Buffer.alloc(0));
          hard = setTimeout(() => {
            wire.fail(new DbError('timeout', 'The statement was stopped: the database did not stop it when asked, so the connection was closed.'));
            destroy();
          }, attentionGraceMs);
        };
        const limit = timeoutMs === null ? '' : ` of ${Math.round(timeoutMs / 1000)} seconds`;
        const timer =
          timeoutMs === null
            ? null
            : setTimeout(() => {
                timedOut = true;
                stopServer();
              }, timeoutMs);
        try {
          const headers = Buffer.alloc(22);
          headers.writeUInt32LE(22, 0);
          headers.writeUInt32LE(18, 4);
          headers.writeUInt16LE(2, 8);
          transaction.copy(headers, 10);
          headers.writeUInt32LE(1, 18);
          wire.sendMessage(PKT_SQL_BATCH, Buffer.concat([headers, ucs2(sql)]));
          let answer;
          try {
            answer = await readResponse(maxRows, overflow === 'stop' ? stopServer : null);
            // The answer had ended before the "stop" arrived: the server's acknowledgement follows in an answer of its own.
            while (attention && !answer.attentionAcknowledged) {
              const next = await readResponse(0, null);
              if (next.attentionAcknowledged) break;
            }
          } catch (err) {
            if (timedOut && err instanceof DbError && err.kind !== 'timeout') throw new DbError('timeout', `The statement was stopped: it ran longer than the limit${limit}.`);
            throw err;
          }
          if (timedOut) throw new DbError('timeout', `The statement was stopped: it ran longer than the limit${limit}.`);
          if (answer.failure !== null) throw answer.failure;
          return answer.outcome;
        } finally {
          if (timer !== null) clearTimeout(timer);
          if (hard !== null) clearTimeout(hard);
        }
      };

      /** The app's own housekeeping batches. A failure here means the session is not in the state the app needs. */
      const control = async (sql: string): Promise<void> => {
        await run(sql, 0, connectTimeoutMs);
      };
      const endTransaction = async (): Promise<void> => {
        if (!closed) await control('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION').catch(() => undefined);
      };
      const sameTransaction = (before: Buffer): boolean => !transaction.equals(ZERO_DESCRIPTOR) && transaction.equals(before);

      const inRolledBack = async <T>(setup: string, work: (opened: Buffer) => Promise<T>): Promise<T> => {
        await control(`${setup}; BEGIN TRANSACTION`);
        const opened = transaction;
        try {
          return await work(opened);
        } finally {
          // Nothing is kept: whatever ran, the transaction is undone.
          await endTransaction();
        }
      };

      const toResult = (outcome: RunOutcome, withCount: boolean): QueryResult => ({
        columns: outcome.columns,
        rows: outcome.rows,
        truncated: outcome.truncated,
        ...(withCount && outcome.columns.length === 0 && outcome.affected !== undefined ? { rowsAffected: outcome.affected } : {}),
      });
      const lockWait = (timeoutMs: number): string => `SET LOCK_TIMEOUT ${Math.max(1, Math.floor(timeoutMs))}`;

      return {
        async query(sql: string, limits: QueryLimits): Promise<QueryResult> {
          if (options.unwrapped === true) return toResult(await run(sql, limits.maxRows, limits.timeoutMs, 'drain'), true);
          if (!opts.readOnly) {
            // No row limit is set at the server here: for a change it would limit how many rows are changed.
            await control(`SET ROWCOUNT 0; ${lockWait(limits.timeoutMs)}; BEGIN TRANSACTION`);
            const opened = transaction;
            let outcome: RunOutcome;
            try {
              outcome = await run(sql, limits.maxRows, limits.timeoutMs, 'drain');
            } catch (err) {
              await endTransaction();
              throw err;
            }
            if (!sameTransaction(opened)) {
              await endTransaction();
              destroy();
              throw new DbError('statement', 'The statement ended the app’s transaction itself instead of changing data, so the app cannot say what was kept. Check the data before trying again.');
            }
            if (outcome.completed > 1) {
              await endTransaction();
              throw new DbError('statement', 'The change was not kept: the text holds more than one statement, and only one is run at a time.');
            }
            await control('COMMIT TRANSACTION');
            return toResult(outcome, true);
          }
          return inRolledBack(`SET ROWCOUNT ${limits.maxRows + 1}; ${lockWait(limits.timeoutMs)}`, async (opened) => {
            const outcome = await run(sql, limits.maxRows, limits.timeoutMs, 'stop');
            // The statement ran inside the app's own transaction, which is about to be undone. If that
            // transaction is no longer the open one, the text was not the read it was taken for.
            if (!sameTransaction(opened)) {
              destroy();
              throw new DbError('statement', 'The statement was stopped: it tried to leave read-only mode.');
            }
            if (outcome.completed > 1) throw new DbError('statement', 'The database was sent more than one statement in one text. Nothing it did was kept; only one statement is run at a time.');
            // A read hands rows back. A statement that did not was something else, and this server would have let it run:
            // it is about to be undone with the transaction, and it is reported, not passed off as an empty result.
            if (outcome.columns.length === 0) throw new DbError('read-only', 'The statement was not a read, and this connection only reads. Whatever it did was undone.');
            return toResult(outcome, false);
          });
        },
        async schema(): Promise<DbSchema> {
          const hidden = `('sys', 'INFORMATION_SCHEMA')`;
          return inRolledBack('SET ROWCOUNT 0', async () => {
            const tables = await run(
              `SELECT TOP (${MAX_SCHEMA_TABLES + 1}) TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA NOT IN ${hidden} ORDER BY TABLE_SCHEMA, TABLE_NAME`,
              MAX_SCHEMA_TABLES + 1,
              connectTimeoutMs,
            );
            const columns = await run(
              `SELECT TOP (${MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS}) TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE + CASE WHEN DATA_TYPE IN ('text', 'ntext', 'image', 'xml') OR CHARACTER_MAXIMUM_LENGTH IS NULL THEN '' WHEN CHARACTER_MAXIMUM_LENGTH = -1 THEN '(max)' ELSE '(' + CAST(CHARACTER_MAXIMUM_LENGTH AS varchar(12)) + ')' END, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA NOT IN ${hidden} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
              MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS,
              connectTimeoutMs,
            );
            const keys = closed
              ? null
              : await run(
                  `SELECT TOP (20000) k.s, k.t, k.c, k.kind, k.rs, k.rt, k.rc FROM (` +
                    `SELECT s.name AS s, t.name AS t, c.name AS c, 'p' AS kind, CAST(NULL AS sysname) AS rs, CAST(NULL AS sysname) AS rt, CAST(NULL AS sysname) AS rc FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE i.is_primary_key = 1 ` +
                    `UNION ALL SELECT s.name, t.name, c.name, 'f', rs.name, rt.name, rc.name FROM sys.foreign_key_columns f JOIN sys.tables t ON t.object_id = f.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = f.parent_object_id AND c.column_id = f.parent_column_id JOIN sys.tables rt ON rt.object_id = f.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id JOIN sys.columns rc ON rc.object_id = f.referenced_object_id AND rc.column_id = f.referenced_column_id` +
                    `) k`,
                  20_000,
                  connectTimeoutMs,
                ).catch(() => null);
            return assembleSchema(tables.rows, columns.rows, keys?.rows ?? [], 'dbo');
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
            // The protocol has no goodbye message: closing the connection is the goodbye.
            const timer = setTimeout(finish, 500);
            live.once('error', () => {
              clearTimeout(timer);
              finish();
            });
            live.end(() => {
              clearTimeout(timer);
              finish();
            });
          });
        },
      };
    },
  };
}
