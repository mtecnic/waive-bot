import type { TableCaps } from './blocks';
import { TableBuilder } from './blocks';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import type { OleFile } from './ole';
import { LEGACY_DAMAGED_MESSAGE, LEGACY_ENCRYPTED_MESSAGE, StreamView } from './ole';
import type { SheetContent, WorkbookContent } from './xlsx';
import { BUILTIN_DATE_FORMATS, isDateFormatCode, serialToDate, tidyNumber } from './xlsx';

/**
 * The cells of an Excel workbook in the binary format of Excel 97 to 2003
 * (.xls, "BIFF8"). The workbook is one stream of records, each a number
 * saying what it is, a length, and that many bytes. Read here: the names of
 * the sheets, the table of shared texts, and the cells that hold a text, a
 * number, a yes/no or the stored result of a formula. Formulas are never
 * worked out, exactly as for current Excel files.
 */

const MAX_STREAM_BYTES = 150 * 1024 * 1024;
const MAX_SHARED_STRINGS = 2_000_000;
const MAX_SHARED_CHARS = 64 * 1024 * 1024;
const MAX_FORMATS = 65_536;

const BOF = 0x0809;
const EOF = 0x000a;
const FILEPASS = 0x002f;
const CONTINUE = 0x003c;
const DATEMODE = 0x0022;
const BOUNDSHEET = 0x0085;
const SST = 0x00fc;
const FORMAT = 0x041e;
const XF = 0x00e0;
const LABELSST = 0x00fd;
const LABEL = 0x0204;
const NUMBER = 0x0203;
const RK = 0x027e;
const MULRK = 0x00bd;
const FORMULA = 0x0006;
const STRING = 0x0207;
const BOOLERR = 0x0205;

const TOO_OLD = 'This Excel file is in a format older than Excel 97, which is not read. Saving it again as a current Excel file makes it readable.';
const MACRO_SHEET = 'This workbook contains macro sheets (small programs). Documents with macros are never opened.';

const ERRORS: Readonly<Record<number, string>> = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A' };

function damaged(): ParseFailure {
  return new ParseFailure('malformed', LEGACY_DAMAGED_MESSAGE);
}

function workbookStream(ole: OleFile): StreamView | null {
  const entry = ole.find('Workbook') ?? ole.find('Book');
  return entry === undefined ? null : new StreamView(ole.read(entry, MAX_STREAM_BYTES));
}

interface RecordAt {
  id: number;
  /** Offset of the record's data. */
  at: number;
  size: number;
}

/** The record that starts at `at`, or null at the end of the stream. */
function recordAt(stream: StreamView, at: number): RecordAt | null {
  if (at + 4 > stream.length) return null;
  const size = stream.u16(at + 2);
  if (at + 4 + size > stream.length) return null;
  return { id: stream.u16(at), at: at + 4, size };
}

/** Whether the workbook says it is encrypted (or scrambled with a password). False when that cannot be read. */
export function xlsIsEncrypted(ole: OleFile): boolean {
  try {
    const stream = workbookStream(ole);
    if (stream === null) return false;
    let at = 0;
    for (let n = 0; n < 200; n += 1) {
      const record = recordAt(stream, at);
      if (record === null || record.id === EOF) return false;
      if (record.id === FILEPASS) return true;
      at = record.at + record.size;
    }
    return false;
  } catch {
    return false;
  }
}

const latin1 = new TextDecoder('latin1');
const utf16 = new TextDecoder('utf-16le');

/** A text whose length is one or two bytes, then a flag byte saying one byte or two per character. */
function readString(stream: StreamView, at: number, lengthBytes: 1 | 2): string {
  const chars = lengthBytes === 1 ? stream.u8(at) : stream.u16(at);
  const flags = stream.u8(at + lengthBytes);
  let from = at + lengthBytes + 1;
  if ((flags & 0x08) !== 0) from += 2;
  if ((flags & 0x04) !== 0) from += 4;
  return (flags & 0x01) !== 0 ? utf16.decode(stream.slice(from, chars * 2)) : latin1.decode(stream.slice(from, chars));
}

/**
 * The table of shared texts. It is usually longer than one record can be, so
 * it runs on through "continue" records; where a text is cut by such a
 * border, the next record begins with a new flag byte saying how the rest of
 * that text is stored.
 */
function readSharedStrings(stream: StreamView, first: RecordAt, budget: Budget): string[] {
  const chunks: { at: number; end: number }[] = [{ at: first.at, end: first.at + first.size }];
  let after = first.at + first.size;
  for (;;) {
    const record = recordAt(stream, after);
    if (record === null || record.id !== CONTINUE) break;
    chunks.push({ at: record.at, end: record.at + record.size });
    after = record.at + record.size;
  }
  let chunk = 0;
  let at = first.at;
  /** Moves to the next record when this one is used up. False at the very end. */
  const settle = (): boolean => {
    while (at >= (chunks[chunk]?.end ?? 0)) {
      chunk += 1;
      const next = chunks[chunk];
      if (next === undefined) return false;
      at = next.at;
    }
    return true;
  };
  const byte = (): number => {
    if (!settle()) throw damaged();
    at += 1;
    return stream.u8(at - 1);
  };
  const u16 = (): number => byte() | (byte() << 8);
  const u32 = (): number => (u16() | (u16() << 16)) >>> 0;
  const skip = (count: number): void => {
    let left = count;
    while (left > 0) {
      if (!settle()) throw damaged();
      const step = Math.min(left, (chunks[chunk]?.end ?? 0) - at);
      at += step;
      left -= step;
    }
  };

  u32();
  const unique = u32();
  const strings: string[] = [];
  let totalChars = 0;
  for (let i = 0; i < unique && strings.length < MAX_SHARED_STRINGS; i += 1) {
    if (!settle()) break;
    const chars = u16();
    let flags = byte();
    const runs = (flags & 0x08) !== 0 ? u16() : 0;
    const extra = (flags & 0x04) !== 0 ? u32() : 0;
    totalChars += chars;
    if (totalChars > MAX_SHARED_CHARS) throw new ParseFailure('too-large', 'This workbook holds more text than can be read from one file.');
    let text = '';
    let left = chars;
    while (left > 0) {
      if (at >= (chunks[chunk]?.end ?? 0)) {
        // The text crosses into the next record, which restates how it is stored.
        if (!settle()) throw damaged();
        flags = byte();
      }
      const wide = (flags & 0x01) !== 0;
      const room = (chunks[chunk]?.end ?? 0) - at;
      const take = Math.min(left, wide ? Math.floor(room / 2) : room);
      if (take <= 0) throw damaged();
      text += wide ? utf16.decode(stream.slice(at, take * 2)) : latin1.decode(stream.slice(at, take));
      at += wide ? take * 2 : take;
      left -= take;
    }
    skip(runs * 4);
    skip(extra);
    strings.push(text);
    if (i % 4096 === 0) budget.check();
  }
  return strings;
}

/** A number packed into four bytes: a whole number or the top half of a decimal one, optionally in hundredths. */
export function decodeRk(rk: number): number {
  const hundredths = (rk & 0x01) !== 0;
  let value: number;
  if ((rk & 0x02) !== 0) value = rk >> 2;
  else {
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setUint32(4, rk & 0xfffffffc, true);
    value = buffer.getFloat64(0, true);
  }
  return hundredths ? value / 100 : value;
}

interface SheetRef {
  name: string;
  offset: number;
  hidden: boolean;
  /** 0 is a worksheet; 1 a macro sheet; 2 a chart; 6 a module of program code. */
  type: number;
}

function readSheet(stream: StreamView, offset: number, shared: string[], dateFormat: (xf: number) => boolean, date1904: boolean, caps: TableCaps, budget: Budget): TableBuilder {
  const builder = new TableBuilder(caps);
  let rowIndex = -1;
  let row = new Map<number, string>();
  let pendingString: { row: number; col: number } | null = null;
  const put = (r: number, col: number, text: string): void => {
    if (r !== rowIndex) {
      // Cells are stored row by row; a new row number closes the one before.
      if (row.size > 0) builder.add(row);
      row = new Map();
      rowIndex = r;
    }
    if (text !== '') row.set(col, text);
  };
  const number = (value: number, xf: number): string => (dateFormat(xf) ? serialToDate(value, date1904) : tidyNumber(String(value)));

  let at = offset;
  const first = recordAt(stream, at);
  if (first === null || first.id !== BOF) throw damaged();
  at = first.at + first.size;
  for (let n = 0; ; n += 1) {
    if (n % 2048 === 0) budget.check();
    const record = recordAt(stream, at);
    if (record === null || record.id === EOF) break;
    at = record.at + record.size;
    const base = record.at;
    // A sheet may hold a chart or a pivot table as a part of its own, bracketed by a start and an end; it is passed over.
    if (record.id === BOF) {
      for (let depth = 1; depth > 0; ) {
        const inner = recordAt(stream, at);
        if (inner === null) break;
        at = inner.at + inner.size;
        if (inner.id === BOF) depth += 1;
        else if (inner.id === EOF) depth -= 1;
      }
      continue;
    }
    if (record.id === STRING) {
      if (pendingString !== null && record.size >= 3) put(pendingString.row, pendingString.col, readString(stream, base, 2));
      pendingString = null;
      continue;
    }
    if (record.size < 6) continue;
    const r = stream.u16(base);
    const col = stream.u16(base + 2);
    const xf = stream.u16(base + 4);
    switch (record.id) {
      case LABELSST:
        if (record.size >= 10) put(r, col, shared[stream.u32(base + 6)] ?? '');
        break;
      case LABEL:
        if (record.size >= 9) put(r, col, readString(stream, base + 6, 2));
        break;
      case NUMBER:
        if (record.size >= 14) put(r, col, number(stream.f64(base + 6), xf));
        break;
      case RK:
        if (record.size >= 10) put(r, col, number(decodeRk(stream.u32(base + 6)), xf));
        break;
      case MULRK: {
        // A run of packed numbers in one row: the first column, six bytes per cell, then the last column.
        const cells = Math.floor((record.size - 6) / 6);
        for (let i = 0; i < cells; i += 1) put(r, col + i, number(decodeRk(stream.u32(base + 4 + i * 6 + 2)), stream.u16(base + 4 + i * 6)));
        break;
      }
      case BOOLERR:
        if (record.size >= 8) {
          const value = stream.u8(base + 6);
          put(r, col, stream.u8(base + 7) === 0 ? (value === 0 ? 'FALSE' : 'TRUE') : (ERRORS[value] ?? '#ERROR'));
        }
        break;
      case FORMULA: {
        if (record.size < 14) break;
        // The stored result: a number, unless the last two of its eight bytes are all ones; then the first byte says what it is.
        if (stream.u16(base + 12) !== 0xffff) {
          put(r, col, number(stream.f64(base + 6), xf));
          break;
        }
        const kind = stream.u8(base + 6);
        const value = stream.u8(base + 8);
        if (kind === 0) pendingString = { row: r, col };
        else if (kind === 1) put(r, col, value === 0 ? 'FALSE' : 'TRUE');
        else if (kind === 2) put(r, col, ERRORS[value] ?? '#ERROR');
        break;
      }
      default:
        break;
    }
  }
  if (row.size > 0) builder.add(row);
  return builder;
}

export function readXls(ole: OleFile, budget: Budget, caps: TableCaps, maxSheets: number): WorkbookContent {
  const stream = workbookStream(ole);
  if (stream === null) throw damaged();
  const start = recordAt(stream, 0);
  if (start === null || start.id !== BOF || start.size < 4) {
    // Excel 2 to 4 used other start records and no container; Excel 5 and 95 use this one with an older version number.
    throw new ParseFailure('unsupported', TOO_OLD);
  }
  if (stream.u16(start.at) !== 0x0600) throw new ParseFailure('unsupported', TOO_OLD);

  const sheets: SheetRef[] = [];
  let shared: string[] = [];
  let date1904 = false;
  const customFormats = new Map<number, boolean>();
  const xfFormats: number[] = [];
  let at = start.at + start.size;
  for (let n = 0; ; n += 1) {
    if (n % 2048 === 0) budget.check();
    const record = recordAt(stream, at);
    if (record === null || record.id === EOF) break;
    at = record.at + record.size;
    const base = record.at;
    if (record.id === FILEPASS) throw new ParseFailure('encrypted', LEGACY_ENCRYPTED_MESSAGE);
    else if (record.id === DATEMODE && record.size >= 2) date1904 = stream.u16(base) === 1;
    else if (record.id === BOUNDSHEET && record.size >= 8) {
      sheets.push({ offset: stream.u32(base), hidden: (stream.u8(base + 4) & 0x03) !== 0, type: stream.u8(base + 5) & 0x0f, name: readString(stream, base + 6, 1) });
    } else if (record.id === SST && record.size >= 8) shared = readSharedStrings(stream, record, budget);
    else if (record.id === FORMAT && record.size >= 5 && customFormats.size < MAX_FORMATS) customFormats.set(stream.u16(base), isDateFormatCode(readString(stream, base + 2, 2)));
    else if (record.id === XF && record.size >= 4 && xfFormats.length < MAX_FORMATS) xfFormats.push(stream.u16(base + 2));
  }
  if (sheets.some((sheet) => sheet.type === 1 || sheet.type === 6)) throw new ParseFailure('macro', MACRO_SHEET);

  const dateFormat = (xf: number): boolean => {
    const format = xfFormats[xf];
    return format !== undefined && (customFormats.get(format) ?? BUILTIN_DATE_FORMATS.has(format));
  };
  const worksheets = sheets.filter((sheet) => sheet.type === 0);
  const out: SheetContent[] = [];
  const warnings: string[] = [];
  for (const sheet of worksheets.slice(0, maxSheets)) {
    const table = readSheet(stream, sheet.offset, shared, dateFormat, date1904, caps, budget);
    out.push({ name: sheet.name, hidden: sheet.hidden, rows: table.rows, moreRows: table.moreRows, moreCols: table.moreCols });
  }
  const charts = sheets.length - worksheets.length;
  if (charts > 0) warnings.push(`${charts} chart sheet${charts === 1 ? ' was' : 's were'} left out: a chart holds no text.`);
  if (out.some((sheet) => sheet.hidden)) warnings.push('This workbook has hidden sheets; they are included and marked.');
  return { sheets: out, moreSheets: Math.max(0, worksheets.length - maxSheets), warnings };
}
