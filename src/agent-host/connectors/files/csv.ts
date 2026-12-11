/**
 * Reading and writing CSV text, by the rules spreadsheets really use
 * (RFC 4180 and what Excel saves): a cell is quoted when it holds the
 * separator, a quote or a line break; a quote inside a quoted cell is
 * doubled; a file may start with a byte-order mark; lines end in CRLF, LF
 * or, from old Macs, a lone CR. Nothing here evaluates anything: a cell is
 * text.
 */

export type CsvDelimiter = ',' | ';' | '\t';
export type CsvEol = '\r\n' | '\n' | '\r';

export interface ParsedCsv {
  rows: string[][];
  delimiter: CsvDelimiter;
  /** The file's own line ending: the first one found outside a quoted cell. Null when it has none yet. */
  eol: CsvEol | null;
  /** The text started with a byte-order mark. */
  bom: boolean;
  /** The last line is closed by a line ending, so a new row starts on a line of its own. */
  endsWithEol: boolean;
  /** A quoted cell was still open at the end of the text: the file is cut short or is not CSV. */
  unterminated: boolean;
}

const BOM = '﻿';

/**
 * Which character separates cells: the one that occurs most often outside
 * quotes on the first line. Excel writes semicolons wherever the comma is
 * the decimal mark, and tab-separated exports are common; a file with one
 * column has none and is read with commas.
 */
export function detectDelimiter(text: string): CsvDelimiter {
  const counts: Record<CsvDelimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (let i = text.startsWith(BOM) ? 1 : 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && (ch === ',' || ch === ';' || ch === '\t')) counts[ch] += 1;
  }
  if (counts[';'] > counts[','] && counts[';'] >= counts['\t']) return ';';
  if (counts['\t'] > counts[','] && counts['\t'] > counts[';']) return '\t';
  return ',';
}

/** Parses the whole text. One pass, no regular expressions over the content. */
export function parseCsv(input: string, delimiter?: CsvDelimiter): ParsedCsv {
  const bom = input.startsWith(BOM);
  const text = bom ? input.slice(1) : input;
  const sep = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  /** The cell being read began with a quote, so it exists even when it is empty. */
  let wasQuoted = false;
  let eol: CsvEol | null = null;
  let endsWithEol = false;
  const endRow = (): void => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = '';
    wasQuoted = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    endsWithEol = false;
    if (ch === '"' && cell === '' && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
    } else if (ch === sep) {
      row.push(cell);
      cell = '';
      wasQuoted = false;
    } else if (ch === '\r' || ch === '\n') {
      const found: CsvEol = ch === '\r' ? (text[i + 1] === '\n' ? '\r\n' : '\r') : '\n';
      if (found === '\r\n') i += 1;
      eol ??= found;
      endRow();
      endsWithEol = true;
    } else {
      cell += ch;
    }
  }
  // What is left after the last line ending is a row only when something is on it.
  if (cell !== '' || wasQuoted || row.length > 0) endRow();
  return { rows, delimiter: sep, eol, bom, endsWithEol: text === '' ? true : endsWithEol, unterminated: quoted };
}

/** One cell as it is written: quoted only when it has to be. */
export function encodeCell(value: string, delimiter: CsvDelimiter): string {
  const needsQuotes = value.includes(delimiter) || value.includes('"') || value.includes('\n') || value.includes('\r') || /^\s|\s$/.test(value);
  return needsQuotes ? `"${value.replaceAll('"', '""')}"` : value;
}

export function encodeRow(cells: readonly string[], delimiter: CsvDelimiter): string {
  // A row of one empty cell would be an empty line, which readers skip: it is written as "" so it stays a row.
  if (cells.length === 1 && cells[0] === '') return '""';
  return cells.map((cell) => encodeCell(cell, delimiter)).join(delimiter);
}

/**
 * The exact text to add at the end of a file so that `rows` become its last
 * rows: a line ending first when the last line is not closed, then each row
 * followed by the file's own line ending.
 */
export function appendText(rows: readonly (readonly string[])[], file: Pick<ParsedCsv, 'delimiter' | 'eol' | 'endsWithEol'>, defaultEol: CsvEol): string {
  const eol = file.eol ?? defaultEol;
  return `${file.endsWithEol ? '' : eol}${rows.map((row) => `${encodeRow(row, file.delimiter)}${eol}`).join('')}`;
}

/**
 * Why a cell may not be written, or null. A spreadsheet program runs a cell
 * that starts with `=`, `@`, or a sign followed by anything but a number as
 * a formula when the owner next opens the file, and a formula can fetch
 * addresses or start programs. A bot's row is text; it never needs that.
 * Plain numbers with a sign ("-12.50") are numbers and pass.
 */
export function formulaRisk(value: string): string | null {
  if (value === '') return null;
  const first = value[0] ?? '';
  if (first === '=' || first === '@' || first === '\t' || first === '\r') return 'it starts with a character that makes spreadsheet programs run the cell as a formula';
  if ((first === '+' || first === '-') && value.length > 1 && !/^[+-]\s?\d[\d\s.,]*%?$/.test(value)) return 'it starts with a plus or minus sign and is not a number, so spreadsheet programs would run it as a formula';
  return null;
}

/** A cell as a number, when it plainly is one ("1200", "-3.5", "1,200.50", "12,5"). Otherwise null. */
export function cellNumber(value: string): number | null {
  const text = value.trim();
  if (text === '' || !/^[+-]?(\d[\d ,.']*\d|\d)$/.test(text)) return null;
  let digits = text.replace(/[ ']/g, '');
  const comma = digits.lastIndexOf(',');
  const dot = digits.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    // Both marks: the one further right is the decimal mark.
    digits = comma > dot ? digits.replaceAll('.', '').replace(',', '.') : digits.replaceAll(',', '');
  } else if (comma >= 0) {
    // Only commas: thousands when every group after one has three digits ("1,200,000"), a decimal mark otherwise ("12,5").
    digits = /^[+-]?\d{1,3}(,\d{3})+$/.test(digits) ? digits.replaceAll(',', '') : digits.split(',').length === 2 ? digits.replace(',', '.') : '';
  } else if (dot >= 0 && digits.split('.').length > 2) {
    digits = /^[+-]?\d{1,3}(\.\d{3})+$/.test(digits) ? digits.replaceAll('.', '') : '';
  }
  if (digits === '') return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
}
