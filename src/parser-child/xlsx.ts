import type { TableCaps } from './blocks';
import { TableBuilder } from './blocks';
import type { Budget } from './budget';
import { attr, parseXml, prefixedAttr } from './xml';
import type { ZipArchive } from './zip';
import { readPart, readRelationships, resolveTarget } from './ooxml';

export interface SheetContent {
  name: string;
  hidden: boolean;
  rows: string[][];
  moreRows: number;
  moreCols: number;
}

export interface WorkbookContent {
  sheets: SheetContent[];
  moreSheets: number;
  warnings: string[];
}

const MAX_SHARED_STRINGS = 2_000_000;
/** A cell reference is a column in letters and a row in digits: "BC12". */
function columnOf(ref: string | undefined): number {
  if (ref === undefined) return -1;
  let col = 0;
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) col = col * 26 + (code - 64);
    else if (code >= 97 && code <= 122) col = col * 26 + (code - 96);
    else break;
    if (col > 20_000) return -1;
  }
  return col - 1;
}

function readSharedStrings(zip: ZipArchive, path: string, budget: Budget): string[] {
  const xml = readPart(zip, path);
  const strings: string[] = [];
  if (xml === null) return strings;
  let current: string | null = null;
  let inText = false;
  let phonetic = 0;
  parseXml(
    xml,
    {
      open(name, _attrs, selfClosing): void {
        if (name === 'si') {
          current = '';
          if (selfClosing) {
            strings.push('');
            current = null;
          }
        } else if (name === 'rPh' && !selfClosing) phonetic += 1;
        else if (name === 't' && phonetic === 0) inText = !selfClosing;
      },
      text(text): void {
        if (inText && current !== null) current += text;
      },
      close(name): void {
        if (name === 't') inText = false;
        else if (name === 'rPh') phonetic = Math.max(0, phonetic - 1);
        else if (name === 'si' && current !== null) {
          if (strings.length < MAX_SHARED_STRINGS) strings.push(current);
          current = null;
        }
      },
    },
    () => budget.check(),
  );
  return strings;
}

export const BUILTIN_DATE_FORMATS: ReadonlySet<number> = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** A custom number format shows a date or time when, outside quotes and brackets, it uses date letters. */
export function isDateFormatCode(code: string): boolean {
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '');
  if (/general/i.test(bare)) return false;
  return /[ymdhs]/i.test(bare);
}

/** For each cell style index: whether its number format is a date. */
function readDateStyles(zip: ZipArchive, path: string, budget: Budget): boolean[] {
  const xml = readPart(zip, path);
  const out: boolean[] = [];
  if (xml === null) return out;
  const custom = new Map<number, boolean>();
  let inCellXfs = false;
  parseXml(
    xml,
    {
      open(name, attrs, selfClosing): void {
        if (name === 'numFmt') custom.set(Number(attr(attrs, 'numFmtId')), isDateFormatCode(attr(attrs, 'formatCode') ?? ''));
        else if (name === 'cellXfs') inCellXfs = !selfClosing;
        else if (name === 'xf' && inCellXfs) {
          const id = Number(attr(attrs, 'numFmtId') ?? '0');
          out.push(custom.get(id) ?? BUILTIN_DATE_FORMATS.has(id));
        }
      },
      close(name): void {
        if (name === 'cellXfs') inCellXfs = false;
      },
    },
    () => budget.check(),
  );
  return out;
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

/** A spreadsheet's day number as a date. Day 0 is 30 December 1899 (or 1 January 1904 in the old Mac system). */
export function serialToDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return String(serial);
  const days = Math.floor(serial);
  const seconds = Math.round((serial - days) * 86_400);
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const when = new Date(base + days * 86_400_000 + seconds * 1000);
  const date = `${pad(when.getUTCFullYear(), 4)}-${pad(when.getUTCMonth() + 1)}-${pad(when.getUTCDate())}`;
  const time = `${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())}${when.getUTCSeconds() !== 0 ? `:${pad(when.getUTCSeconds())}` : ''}`;
  if (seconds === 0) return date;
  return days === 0 ? time : `${date} ${time}`;
}

/** A stored number as a person would write it: binary noise ("0.30000000000000004") is rounded away. */
export function tidyNumber(raw: string): string {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value)) return raw;
  return String(Number.parseFloat(value.toPrecision(15)));
}

function readSheet(xml: string, shared: string[], dateStyles: boolean[], date1904: boolean, caps: TableCaps, budget: Budget): { builder: TableBuilder; uncached: number } {
  const builder = new TableBuilder(caps);
  let row: Map<number, string> | null = null;
  let nextCol = 0;
  let cell: { col: number; type: string; style: number; value: string; formula: boolean; inline: string } | null = null;
  let capture: 'v' | 't' | null = null;
  let uncached = 0;
  parseXml(
    xml,
    {
      open(name, attrs, selfClosing): void {
        if (name === 'row') {
          row = new Map();
          nextCol = 0;
        } else if (name === 'c' && row !== null) {
          const byRef = columnOf(attr(attrs, 'r'));
          const col = byRef >= 0 ? byRef : nextCol;
          nextCol = col + 1;
          cell = selfClosing ? null : { col, type: attr(attrs, 't') ?? 'n', style: Number(attr(attrs, 's') ?? '-1'), value: '', formula: false, inline: '' };
        } else if (cell !== null && name === 'v') capture = selfClosing ? null : 'v';
        else if (cell !== null && name === 't') capture = selfClosing ? null : 't';
        else if (cell !== null && name === 'f') cell.formula = true;
      },
      text(text): void {
        if (cell === null || capture === null) return;
        if (capture === 'v') cell.value += text;
        else cell.inline += text;
      },
      close(name): void {
        if (name === 'v' || name === 't') capture = null;
        else if (name === 'c' && cell !== null && row !== null) {
          let text = '';
          const raw = cell.value;
          // A formula is never worked out here: the value the spreadsheet program stored with it is what is read.
          if (cell.type === 's') text = shared[Number(raw)] ?? '';
          else if (cell.type === 'inlineStr') text = cell.inline;
          else if (cell.type === 'str' || cell.type === 'e' || cell.type === 'd') text = raw;
          else if (cell.type === 'b') text = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
          else if (raw !== '') text = dateStyles[cell.style] === true ? serialToDate(Number(raw), date1904) : tidyNumber(raw);
          if (text === '' && cell.formula) uncached += 1;
          if (text !== '') row.set(cell.col, text);
          cell = null;
        } else if (name === 'row' && row !== null) {
          builder.add(row);
          row = null;
          budget.check();
        }
      },
    },
    () => budget.check(),
  );
  return { builder, uncached };
}

export function readXlsx(zip: ZipArchive, budget: Budget, caps: TableCaps, maxSheets: number): WorkbookContent {
  const workbookPart = 'xl/workbook.xml';
  const workbook = readPart(zip, workbookPart) ?? '';
  const rels = readRelationships(zip, workbookPart, budget);
  const listed: { name: string; hidden: boolean; path: string }[] = [];
  let date1904 = false;
  parseXml(
    workbook,
    {
      open(name, attrs): void {
        if (name === 'workbookPr') date1904 = ['1', 'true'].includes(attr(attrs, 'date1904') ?? '');
        else if (name === 'sheet') {
          const id = prefixedAttr(attrs, 'id');
          const rel = id === undefined ? undefined : rels.get(id);
          const state = attr(attrs, 'state') ?? 'visible';
          // Only worksheets hold cells; chart and macro sheets have none to read.
          if (rel !== undefined && !rel.external && /worksheet$/.test(rel.type)) listed.push({ name: attr(attrs, 'name') ?? `Sheet ${listed.length + 1}`, hidden: state !== 'visible', path: rel.target });
        }
      },
    },
    () => budget.check(),
  );

  let sharedPath = resolveTarget(workbookPart, 'sharedStrings.xml');
  let stylesPath = resolveTarget(workbookPart, 'styles.xml');
  for (const rel of rels.values()) {
    if (rel.external) continue;
    if (/sharedStrings$/.test(rel.type)) sharedPath = rel.target;
    else if (/\/styles$/.test(rel.type)) stylesPath = rel.target;
  }
  const shared = readSharedStrings(zip, sharedPath, budget);
  const dateStyles = readDateStyles(zip, stylesPath, budget);

  const sheets: SheetContent[] = [];
  const warnings: string[] = [];
  let uncached = 0;
  for (const sheet of listed.slice(0, maxSheets)) {
    budget.check();
    const xml = readPart(zip, sheet.path);
    if (xml === null) continue;
    const read = readSheet(xml, shared, dateStyles, date1904, caps, budget);
    uncached += read.uncached;
    sheets.push({ name: sheet.name, hidden: sheet.hidden, rows: read.builder.rows, moreRows: read.builder.moreRows, moreCols: read.builder.moreCols });
  }
  if (uncached > 0) warnings.push(`${uncached} formula cell${uncached === 1 ? ' has' : 's have'} no stored result and ${uncached === 1 ? 'is' : 'are'} shown empty (formulas are not worked out here).`);
  if (sheets.some((sheet) => sheet.hidden)) warnings.push('This workbook has hidden sheets; they are included and marked.');
  return { sheets, moreSheets: Math.max(0, listed.length - maxSheets), warnings };
}
