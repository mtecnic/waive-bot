import { crc32, deflateRawSync } from 'node:zlib';

/**
 * Writes an Excel workbook (.xlsx) from plain columns and rows. Pure: the
 * same input always gives the same bytes, so what the owner approved is what
 * is written.
 *
 * What it never writes: a formula that came from outside. A cell that starts
 * with "=" is text and stays text, because a formula can fetch an address or
 * start another program when the workbook is opened. The one formula in a
 * file is the SUM the app writes itself for a total. No links, no macros, no
 * reference to another file.
 */

export const COLUMN_TYPES = ['text', 'number', 'money', 'date', 'percent'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export type CellValue = string | number | boolean | null;

export interface SheetColumn {
  header: string;
  type?: ColumnType | undefined;
  /** Adds the sum of this column in a last row. Only for number and money. */
  total?: boolean | undefined;
}

export interface SheetInput {
  name: string;
  columns: readonly SheetColumn[];
  rows: readonly (readonly CellValue[])[];
}

/** Excel's own limits. */
export const MAX_SHEET_NAME = 31;
export const MAX_CELL_CHARS = 32_767;

export interface KeptAsText {
  sheet: string;
  column: string;
  /** The row in the sheet, as Excel numbers it: the header is row 1. */
  row: number;
  value: string;
}

export interface Workbook {
  bytes: Buffer;
  /** Cells that did not fit their column's type and were written as the text they are. */
  keptAsText: KeptAsText[];
  /** The names the sheets really got. */
  sheetNames: string[];
}

/** Said in every workbook the app writes, near its start and uncompressed. Another program that saves the file writes its own name there. */
const MADE_HERE = '<Application>waivebot</Application>';

/** True when a file was last saved by the app itself, from its first bytes and without unpacking anything. */
export function isOwnWorkbook(start: Uint8Array): boolean {
  return start[0] === 0x50 && start[1] === 0x4b && Buffer.from(start.buffer, start.byteOffset, Math.min(start.byteLength, 4096)).includes(MADE_HERE);
}

// ----- XML ----------------------------------------------------------------------------------------------

/** Characters XML cannot hold at all, lone surrogates included. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const xml = (text: string): string => text.replace(NOT_XML, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** A cell's text. Excel reads "_x0041_" inside a string as a coded character, so such text is coded itself to come back as typed. */
const cellText = (text: string): string => xml(text.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')).replaceAll('\r\n', '\n').replaceAll('\r', '\n');

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';

/** 0 -> "A", 26 -> "AA". */
export function columnLetters(index: number): string {
  let left = index + 1;
  let letters = '';
  while (left > 0) {
    letters = String.fromCharCode(65 + ((left - 1) % 26)) + letters;
    left = Math.floor((left - 1) / 26);
  }
  return letters;
}

// ----- Values -------------------------------------------------------------------------------------------

/** Excel counts days from the end of 1899. Dates before March 1900 are left as text: Excel miscounts them. */
export function dateSerial(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
  const serial = Math.round((at.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000);
  return serial >= 61 ? serial : null;
}

/** A plain number as a document states it: "238.00", "-4". Nothing with a comma, which means one thing in one country and another in the next. */
function plainNumber(value: CellValue): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^-?\d{1,15}(\.\d{1,15})?$/.test(value.trim())) return null;
  return Number(value.trim());
}

type Cell = { kind: 'empty' } | { kind: 'number'; value: number } | { kind: 'boolean'; value: boolean } | { kind: 'text'; value: string; misfit: boolean };

function cellFor(value: CellValue | undefined, type: ColumnType | undefined): Cell {
  if (value === undefined || value === null || value === '') return { kind: 'empty' };
  if (type === 'number' || type === 'money' || type === 'percent') {
    const number = plainNumber(value);
    return number !== null ? { kind: 'number', value: number } : { kind: 'text', value: String(value), misfit: true };
  }
  if (type === 'date') {
    const serial = typeof value === 'string' ? dateSerial(value) : null;
    return serial !== null ? { kind: 'number', value: serial } : { kind: 'text', value: String(value), misfit: true };
  }
  if (type === 'text') return { kind: 'text', value: String(value), misfit: false };
  if (typeof value === 'number') return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'text', value: String(value), misfit: false };
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  return { kind: 'text', value, misfit: false };
}

// ----- Styles -------------------------------------------------------------------------------------------

/** Places in the list of cell styles below. */
const STYLE = { plain: 0, header: 1, number: 2, money: 3, date: 4, percent: 5, total: 6, totalMoney: 7, quoted: 8, headerRight: 9 } as const;
const STYLE_FOR: Record<ColumnType, number> = { text: STYLE.plain, number: STYLE.number, money: STYLE.money, date: STYLE.date, percent: STYLE.percent };

const STYLES =
  `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts>` +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE7ECF5"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"><color auto="1"/></top><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="10"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>' +
  '<xf numFmtId="4" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right"/></xf></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

// ----- Sheets -------------------------------------------------------------------------------------------

/** Names as Excel takes them: 1 to 31 characters, none of []:*?/\, no apostrophe at an end, and no two alike. */
export function sheetNames(wanted: readonly string[]): string[] {
  const taken = new Set<string>();
  return wanted.map((name, index) => {
    // eslint-disable-next-line no-control-regex
    const clean = name.replace(/[[\]:*?/\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').trim();
    // Excel keeps "History" for itself.
    const base = (clean === '' || clean.toLowerCase() === 'history' ? `Sheet${String(index + 1)}` : clean).slice(0, MAX_SHEET_NAME).trim();
    let found = base;
    for (let n = 2; taken.has(found.toLowerCase()); n += 1) found = `${base.slice(0, MAX_SHEET_NAME - String(n).length - 1).trim()} ${String(n)}`;
    taken.add(found.toLowerCase());
    return found;
  });
}

/** One list of every text in the workbook, each once, as Excel itself keeps them. */
class Strings {
  private readonly at = new Map<string, number>();
  private used = 0;
  index(text: string): number {
    this.used += 1;
    const known = this.at.get(text);
    if (known !== undefined) return known;
    this.at.set(text, this.at.size);
    return this.at.size - 1;
  }
  xml(): string {
    const items = [...this.at.keys()].map((text) => `<si><t xml:space="preserve">${cellText(text)}</t></si>`).join('');
    return `${HEAD}<sst xmlns="${MAIN}" count="${String(this.used)}" uniqueCount="${String(this.at.size)}">${items}</sst>`;
  }
}

/** A sum without the crumbs of binary fractions (0.1 + 0.2). */
const tidy = (value: number): number => Number(value.toPrecision(15));

function sheetXml(sheet: SheetInput, name: string, strings: Strings, keptAsText: KeptAsText[], first: boolean): string {
  const width = sheet.columns.map((column) => column.header.length);
  const sums = sheet.columns.map(() => 0);
  const text = (ref: string, value: string, style: number): string => `<c r="${ref}" s="${String(style)}" t="s"><v>${String(strings.index(value.slice(0, MAX_CELL_CHARS)))}</v></c>`;
  const rows: string[] = [`<row r="1">${sheet.columns.map((column, c) => text(`${columnLetters(c)}1`, column.header, column.type === undefined || column.type === 'text' ? STYLE.header : STYLE.headerRight)).join('')}</row>`];

  sheet.rows.forEach((row, r) => {
    const line = r + 2;
    const cells = sheet.columns.map((column, c) => {
      const ref = `${columnLetters(c)}${String(line)}`;
      const value = row[c];
      const cell = cellFor(value, column.type);
      if (cell.kind === 'empty') return '';
      width[c] = Math.max(width[c] ?? 0, Math.min(200, column.type === 'date' && cell.kind === 'number' ? 10 : Math.max(...String(value).split('\n').map((part) => part.length))));
      if (cell.kind === 'boolean') return `<c r="${ref}" t="b"><v>${cell.value ? '1' : '0'}</v></c>`;
      if (cell.kind === 'text') {
        if (cell.misfit) keptAsText.push({ sheet: name, column: column.header, row: line, value: cell.value });
        // Marked as text the way Excel marks it (a leading apostrophe), so it stays text when somebody edits the cell.
        return text(ref, cell.value, /^\s*[=+\-@]/.test(cell.value) ? STYLE.quoted : STYLE.plain);
      }
      sums[c] = (sums[c] ?? 0) + cell.value;
      return `<c r="${ref}" s="${String(column.type === undefined ? STYLE.number : STYLE_FOR[column.type])}"><v>${String(cell.value)}</v></c>`;
    });
    rows.push(`<row r="${String(line)}">${cells.join('')}</row>`);
  });

  const lastRow = sheet.rows.length + 1;
  const totals = sheet.columns.map((column) => column.total === true && (column.type === 'number' || column.type === 'money') && sheet.rows.length > 0);
  if (totals.includes(true)) {
    const line = lastRow + 1;
    const cells = sheet.columns.map((column, c) => {
      const letters = columnLetters(c);
      if (totals[c] === true) return `<c r="${letters}${String(line)}" s="${String(column.type === 'money' ? STYLE.totalMoney : STYLE.total)}"><f>SUM(${letters}2:${letters}${String(lastRow)})</f><v>${String(tidy(sums[c] ?? 0))}</v></c>`;
      return c === 0 ? text(`A${String(line)}`, 'Total', STYLE.total) : `<c r="${letters}${String(line)}" s="${String(STYLE.total)}"/>`;
    });
    rows.push(`<row r="${String(line)}">${cells.join('')}</row>`);
  }

  const last = columnLetters(sheet.columns.length - 1);
  const cols = width.map((chars, c) => `<col min="${String(c + 1)}" max="${String(c + 1)}" width="${String(Math.min(60, Math.max(8, chars + 2)))}" customWidth="1"/>`).join('');
  return (
    `${HEAD}<worksheet xmlns="${MAIN}"><dimension ref="A1:${last}${String(lastRow + (totals.includes(true) ? 1 : 0))}"/>` +
    `<sheetViews><sheetView${first ? ' tabSelected="1"' : ''} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rows.join('')}</sheetData>` +
    `${sheet.rows.length > 0 ? `<autoFilter ref="A1:${last}${String(lastRow)}"/>` : ''}</worksheet>`
  );
}

// ----- The package --------------------------------------------------------------------------------------

interface Part {
  name: string;
  data: string;
  /** Left uncompressed, so it can be read without unpacking. */
  plain?: boolean;
}

/** A zip file. No dates in it (all say 1 January 1980), so the bytes depend on the content alone. */
function zip(parts: readonly Part[]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, 'utf8');
    const data = Buffer.from(part.data, 'utf8');
    const packed = part.plain === true ? data : deflateRawSync(data);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0); // the version needed to unpack
    shared.writeUInt16LE(0x0800, 2); // names are UTF-8
    shared.writeUInt16LE(part.plain === true ? 0 : 8, 4);
    shared.writeUInt16LE(0, 6);
    shared.writeUInt16LE(0x21, 8);
    shared.writeUInt32LE(crc32(data) >>> 0, 10);
    shared.writeUInt32LE(packed.byteLength, 14);
    shared.writeUInt32LE(data.byteLength, 18);
    shared.writeUInt16LE(name.byteLength, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), shared, name, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), shared, tail, name]));
    files.push(local);
    offset += local.byteLength;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(listing.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listing, end]);
}

export function writeWorkbook(sheets: readonly SheetInput[]): Workbook {
  if (sheets.length === 0) throw new Error('A workbook needs at least one sheet.');
  const names = sheetNames(sheets.map((sheet) => sheet.name));
  const strings = new Strings();
  const keptAsText: KeptAsText[] = [];
  const pages = sheets.map((sheet, index) => sheetXml(sheet, names[index] ?? sheet.name, strings, keptAsText, index === 0));
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const contentTypes =
    `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>` +
    pages.map((_page, i) => `<Override PartName="/xl/worksheets/sheet${String(i + 1)}.xml" ContentType="${type}.worksheet+xml"/>`).join('') +
    `<Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${type}.sharedStrings+xml"/>` +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>';
  const relation = (id: string, kind: string, target: string): string => `<Relationship Id="${id}" Type="${REL}/${kind}" Target="${target}"/>`;
  const workbook =
    `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000"/></bookViews>` +
    `<sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${String(i + 1)}" r:id="rId${String(i + 1)}"/>`).join('')}</sheets></workbook>`;
  const bytes = zip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: 'docProps/app.xml', data: `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">${MADE_HERE}</Properties>`, plain: true },
    { name: '_rels/.rels', data: `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${relation('rId1', 'officeDocument', 'xl/workbook.xml')}${relation('rId2', 'extended-properties', 'docProps/app.xml')}</Relationships>` },
    { name: 'xl/workbook.xml', data: workbook },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${pages.map((_page, i) => relation(`rId${String(i + 1)}`, 'worksheet', `worksheets/sheet${String(i + 1)}.xml`)).join('')}${relation(`rId${String(pages.length + 1)}`, 'styles', 'styles.xml')}${relation(`rId${String(pages.length + 2)}`, 'sharedStrings', 'sharedStrings.xml')}</Relationships>`,
    },
    ...pages.map((data, i) => ({ name: `xl/worksheets/sheet${String(i + 1)}.xml`, data })),
    { name: 'xl/styles.xml', data: STYLES },
    { name: 'xl/sharedStrings.xml', data: strings.xml() },
  ]);
  return { bytes, keptAsText, sheetNames: names };
}
