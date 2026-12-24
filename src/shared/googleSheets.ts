import type { SheetValue } from './connectors';
import { SpreadsheetId } from './connectors';
import { clip, HIDDEN } from './plainText';

/**
 * Google Sheets: the fixed facts of the ready-made connection, and the few
 * ways of writing things down that every process has to agree on: a link, the
 * name of a range, the address of a request, and a cell as it is shown on a
 * card. Read from Google's own description of the interface (Sheets API v4,
 * revision 20261216).
 *
 * The app uses four requests and no others: the titles of a spreadsheet's
 * tabs, the values of ranges, new values for one range, and rows after the
 * last one. What the main process lets through is written separately, in
 * main/broker/sheetsGuard.ts: the builders below and that check share the
 * grammar of a range and nothing else.
 */

export const GOOGLE_SHEETS_ORIGIN = 'https://sheets.googleapis.com';

/** What the owner is asked to allow at the sign-in: reading, or reading and changing. Never both kinds, never Drive. */
export const SHEETS_SCOPE_READ = 'https://www.googleapis.com/auth/spreadsheets.readonly';
export const SHEETS_SCOPE_CHANGE = 'https://www.googleapis.com/auth/spreadsheets';

export function sheetsScopes(connector: { allowChanges: boolean }): string[] {
  return [connector.allowChanges ? SHEETS_SCOPE_CHANGE : SHEETS_SCOPE_READ];
}

// ----- Links ---------------------------------------------------------------

export const SHEET_LINK_EXAMPLE = 'https://docs.google.com/spreadsheets/d/…/edit';

export type SheetLink = { ok: true; id: string } | { ok: false; message: string };

const NOT_A_SHEET_LINK = `This is not the link of a Google spreadsheet. Open the spreadsheet in your browser and copy the whole address; it looks like ${SHEET_LINK_EXAMPLE}`;

/** The id in a link the owner pasted. Nothing but the id is taken from it: every request goes to the one fixed address. */
export function parseSheetLink(text: string): SheetLink {
  const trimmed = text.trim();
  let url: URL;
  try {
    url = new URL(trimmed.length <= 2048 ? trimmed : '');
  } catch {
    return { ok: false, message: NOT_A_SHEET_LINK };
  }
  if (url.protocol !== 'https:' || url.host !== 'docs.google.com' || url.username !== '' || url.password !== '') return { ok: false, message: NOT_A_SHEET_LINK };
  if (/^\/spreadsheets\/(?:u\/\d{1,3}\/)?d\/e\//.test(url.pathname)) {
    return { ok: false, message: 'This is the link of a copy published to the web, not of the spreadsheet itself. Open the spreadsheet where you edit it and copy the address from there.' };
  }
  const id = /^\/spreadsheets\/(?:u\/\d{1,3}\/)?d\/([^/]+)(?:\/.*)?$/.exec(url.pathname)?.[1];
  const parsed = SpreadsheetId.safeParse(id);
  return parsed.success ? { ok: true, id: parsed.data } : { ok: false, message: NOT_A_SHEET_LINK };
}

export function sheetLink(id: string): string {
  return `https://docs.google.com/spreadsheets/d/${id}/edit`;
}

// ----- Ranges --------------------------------------------------------------

/** Rows and columns count from 1; both ends belong to the range. */
export interface CellRange {
  tab: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** ZZZ. Far more columns than a spreadsheet can have, and what three letters can say. */
const LAST_COLUMN = 18_278;

export function columnLetters(column: number): string {
  let left = column;
  let out = '';
  while (left > 0) {
    const digit = (left - 1) % 26;
    out = String.fromCharCode(65 + digit) + out;
    left = (left - 1 - digit) / 26;
  }
  return out;
}

export function columnNumber(letters: string): number | null {
  if (!/^[A-Za-z]{1,3}$/.test(letters)) return null;
  return [...letters.toUpperCase()].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
}

export function cellName(row: number, column: number): string {
  return `${columnLetters(column)}${String(row)}`;
}

/**
 * The one way the app writes a range: the tab's name always between
 * apostrophes, one inside it doubled, and always both corners. So a tab
 * called "A1", "Sheet1!B2" or "it's" is a name and never a second address.
 */
export function rangeText(range: CellRange): string {
  return `'${range.tab.split("'").join("''")}'!${cellName(range.top, range.left)}:${cellName(range.bottom, range.right)}`;
}

/** Reads a range back, and only when it is written exactly as `rangeText` writes it. */
export function parseRange(text: string): CellRange | null {
  const match = /^'((?:[^']|'')+)'!([A-Z]{1,3})([1-9]\d{0,7}):([A-Z]{1,3})([1-9]\d{0,7})$/u.exec(text);
  if (match === null) return null;
  const range: CellRange = {
    tab: (match[1] ?? '').split("''").join("'"),
    left: columnNumber(match[2] ?? '') ?? 0,
    top: Number.parseInt(match[3] ?? '', 10),
    right: columnNumber(match[4] ?? '') ?? 0,
    bottom: Number.parseInt(match[5] ?? '', 10),
  };
  if (range.left < 1 || range.left > range.right || range.right > LAST_COLUMN || range.top > range.bottom) return null;
  return rangeText(range) === text ? range : null;
}

/** "B2:F40" or "B2" as a bot writes it, without a tab. Null when it is neither. */
export function parseCorners(text: string): Omit<CellRange, 'tab'> | null {
  const match = /^([A-Za-z]{1,3})([1-9]\d{0,7})(?::([A-Za-z]{1,3})([1-9]\d{0,7}))?$/.exec(text.trim());
  if (match === null) return null;
  const left = columnNumber(match[1] ?? '') ?? 0;
  const top = Number.parseInt(match[2] ?? '', 10);
  const right = match[3] === undefined ? left : (columnNumber(match[3]) ?? 0);
  const bottom = match[4] === undefined ? top : Number.parseInt(match[4], 10);
  return left <= right && top <= bottom ? { left, top, right, bottom } : null;
}

/** A tab name with a hidden control character, or half of a letter: no request can name it. */
// eslint-disable-next-line no-control-regex -- control characters are what this looks for
const UNNAMEABLE = /[\u0000-\u001f\u007f-\u009f]|\p{Cs}/u;

export function tabCanBeNamed(tab: string): boolean {
  return tab !== '' && !UNNAMEABLE.test(tab);
}

/**
 * Whether a change may be sent to a tab of this name. For a change Google
 * takes the range as a part of the address itself. A slash, a backslash or
 * something that reads as an encoded character would there depend on every
 * server on the way taking it apart the same way, and a tab's name can be
 * chosen by anyone who may edit the spreadsheet. So such a tab is read (the
 * range is then an ordinary parameter) and never written to.
 */
export function tabCanBeChanged(tab: string): boolean {
  return tabCanBeNamed(tab) && !/[/\\]|%[0-9A-Fa-f]{2}/.test(tab);
}

// ----- Requests ------------------------------------------------------------

/** Every character but the ones that mean nothing in an address is written as its code: also the five `encodeURIComponent` leaves. */
export function encodeStrict(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The only parts of a spreadsheet's description that are ever asked for: no owner, no sharing, no cells. */
export const SPREADSHEET_FIELDS = [
  'spreadsheetId',
  'properties.title',
  'sheets.properties.sheetId',
  'sheets.properties.title',
  'sheets.properties.index',
  'sheets.properties.hidden',
  'sheets.properties.sheetType',
  'sheets.properties.gridProperties.rowCount',
  'sheets.properties.gridProperties.columnCount',
].join(',');

/** As displayed, or the content itself (a formula's text, a plain number). */
export type RenderAs = 'FORMATTED_VALUE' | 'FORMULA';

const at = (base: string, id: string): string => `${base}/v4/spreadsheets/${id}`;

export function spreadsheetUrl(base: string, id: string): string {
  return `${at(base, id)}?fields=${encodeStrict(SPREADSHEET_FIELDS)}`;
}

export function valuesUrl(base: string, id: string, ranges: readonly CellRange[], as: RenderAs): string {
  return `${at(base, id)}/values:batchGet?majorDimension=ROWS&valueRenderOption=${as}${ranges.map((range) => `&ranges=${encodeStrict(rangeText(range))}`).join('')}`;
}

export function changeUrl(base: string, id: string, range: CellRange): string {
  return `${at(base, id)}/values/${encodeStrict(rangeText(range))}?valueInputOption=RAW`;
}

export function appendUrl(base: string, id: string, range: CellRange): string {
  return `${at(base, id)}/values/${encodeStrict(rangeText(range))}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
}

/** What a change may hold: whole tables are not written cell by cell, and a card has to stay readable. */
export const SHEETS_MAX_CHANGED_CELLS = 50;
export const SHEETS_MAX_ADDED_ROWS = 50;
export const SHEETS_MAX_COLUMNS = 100;
export const SHEETS_MAX_CELL_CHARS = 2000;
/**
 * How many rows a day go into one spreadsheet by the owner's tick "Bots may add rows here without asking"; after
 * that the app asks. One row every ten minutes, day and night, is 144; a bot running in circles is past it at once.
 */
export const SHEETS_UNASKED_ROWS_A_DAY = 200;
/** The rectangle around the changed cells. The cells between them are sent as "leave as it is". */
export const SHEETS_MAX_CHANGE_AREA = 5000;
/** How many ranges one reading request names. */
export const SHEETS_MAX_READ_RANGES = 50;

/** The body of a change or of added rows: rows of values, `null` for a cell that is left as it is. */
export function valuesBody(values: readonly (readonly (SheetValue | null)[])[]): string {
  return JSON.stringify({ majorDimension: 'ROWS', values });
}

// ----- Names ---------------------------------------------------------------

const HIDDEN_CHAR = new RegExp(`[${HIDDEN}]`, 'gu');

/** A title as the name a bot uses: hidden characters out, blanks to one, never empty, never one that is taken. */
export function spreadsheetName(title: string, taken: readonly string[]): string {
  const plain = title.replace(HIDDEN_CHAR, ' ').replace(/\s+/g, ' ').trim().slice(0, 100).trim() || 'Untitled spreadsheet';
  const used = new Set(taken.map((name) => name.toLowerCase()));
  if (!used.has(plain.toLowerCase())) return plain;
  for (let number = 2; ; number += 1) {
    const next = `${plain} (${String(number)})`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/**
 * What a request for a change is filed under: this kind of change, in this
 * one spreadsheet. The id and not the name, because a name can be given to
 * another spreadsheet later. No "Always" exists for it; an "Allow next time"
 * and the owner's tick for a spreadsheet are matched by it.
 */
export function sheetRuleKey(connectorId: string, operation: string, spreadsheetId: string): string {
  return `connector:${connectorId}:${operation}:${spreadsheetId}`;
}

// ----- What a card shows ----------------------------------------------------

const LINE_BREAK = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/gu;

/**
 * A text from a spreadsheet, or one a bot wrote, as a card shows it: on one
 * line, with every character that would not be seen, or that would turn the
 * reading direction round, written out as its code. Nothing is left out, so
 * two texts that differ look different.
 */
export function shownInFull(text: string): string {
  return text
    .replace(LINE_BREAK, ' ↵ ')
    .replace(HIDDEN_CHAR, (char) => `[U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** Everything Unicode calls a quotation mark or that looks like the double kind, but for the apostrophe-like ones, which cannot end “…”. */
const QUOTES = /(?!['\u2018\u2019\u201a\u201b\u2039\u203a])[\p{Quotation_Mark}\u02ba\u02dd\u02ee\u02f6\u05f4\u2033\u2036\u275b-\u275e\u2760\u276e\u276f\u3003\u{1f676}-\u{1f678}]/gu;
/** The longest name a sentence of the app repeats. Whole names stand on lines of their own. */
export const NAME_IN_SENTENCE_CHARS = 60;

/**
 * A name somebody else may have chosen (a tab, a spreadsheet), between the quotation marks of a sentence of the
 * app. Whatever it holds, it cannot end them: a quotation mark in it becomes an apostrophe, a line break and
 * everything that cannot be seen is written out, and it is cut, with a mark, where it gets long. So what stands
 * after the closing mark is always the app's.
 */
export function nameInQuotes(name: string, max: number = NAME_IN_SENTENCE_CHARS): string {
  const plain = shownInFull(name).replace(QUOTES, "'");
  return `“${plain.length > max ? `${clip(plain, max)}…` : plain}”`;
}

export function holdsHidden(text: string): boolean {
  return shownInFull(text) !== text.replace(LINE_BREAK, ' ↵ ');
}

/** A text that shows nothing: only blanks and characters that cannot be seen. An empty text is not one: it is no value at all. */
const LOOKS_EMPTY = new RegExp(`^[\\s${HIDDEN}]+$`, 'u');
export function looksEmpty(value: SheetValue | null): boolean {
  return typeof value === 'string' && LOOKS_EMPTY.test(value);
}

/** A value on a card. A text that could be taken for a number, a yes/no or nothing at all stands in quotation marks. */
export function shownValue(value: SheetValue | null): string {
  if (value === null || value === '') return '(empty)';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  const shown = shownInFull(value);
  return /^[\s\d.,+-]*$|^\(empty\)$|^(true|false)$|^\s|\s$|^“/i.test(value) ? `“${shown}” (as text)` : shown;
}

/** A text that a spreadsheet would take for a formula if a person typed it. Sent as it is, it stays a text. */
export function looksLikeFormula(value: SheetValue | null): boolean {
  return typeof value === 'string' && /^\s*[=+]/.test(value) && !/^\s*\+[\d.,()\s-]+$/.test(value);
}

/**
 * Whether a card that adds this value has something to point out: what looks like a formula, characters nobody can
 * see, or a text that shows nothing. The owner's tick for rows without asking does not cover such a value: a warning
 * is of use only to somebody who reads it.
 */
export function needsALook(value: SheetValue | null): boolean {
  return looksLikeFormula(value) || looksEmpty(value) || (typeof value === 'string' && holdsHidden(value));
}

/** Data as it was stored, with the same characters written as codes the way JSON writes them: nothing is lost and nothing can hide. */
export function dataInFull(value: unknown): string {
  return (JSON.stringify(value, null, 2) ?? '').replace(HIDDEN_CHAR, (char) =>
    char === '\n' ? char : Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''),
  );
}
