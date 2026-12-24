import { z } from 'zod';
import type { GoogleSheetsConnector } from '../../shared/connectors';
import { SpreadsheetId } from '../../shared/connectors';
import { connectorToolName, SHEETS_TOOL_ADD_ROWS, SHEETS_TOOL_CHANGE_CELLS, sheetsOperations } from '../../shared/connectorTools';
import {
  encodeStrict,
  parseRange,
  SHEETS_MAX_ADDED_ROWS,
  SHEETS_MAX_CELL_CHARS,
  SHEETS_MAX_CHANGE_AREA,
  SHEETS_MAX_CHANGED_CELLS,
  SHEETS_MAX_READ_RANGES,
  SPREADSHEET_FIELDS,
  tabCanBeChanged,
  tabCanBeNamed,
  valuesBody,
} from '../../shared/googleSheets';
import type { CellRange } from '../../shared/googleSheets';
import type { BrokerFetchRequest } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import { findBot } from '../../shared/settings';

/**
 * What the token of a Google Sheets connection may be used for, decided in
 * the main process for every single request. Google's permission is for all
 * spreadsheets of the account: "only these ones, and only reading" exists
 * nowhere but here, so this is where it is enforced and not in the process
 * that reads what models write.
 *
 * Nothing is repaired and nothing is taken out of a request. Four requests
 * are known, each written in exactly one way (shared/googleSheets.ts), and a
 * request that differs from all four by a character is refused as a whole:
 * another method, a slash or a dot written as a code, a second or a missing
 * parameter, parameters in another order, a header more. What Google would
 * have made of it does not have to be known.
 *
 * The settings are read at the moment of the request, not when the handle
 * was made: a spreadsheet taken off the list, changes switched off, a tool
 * taken from the bot or signing out count at once.
 */

/** Why a request was refused, for the activity log. Fixed words: nothing from the request is repeated. */
export type SheetsRefusal =
  | 'the connection is gone or switched off'
  | 'the sign-in has ended'
  | 'not a tool of this bot'
  | 'not one of the requests the app uses'
  | 'a header the app does not send'
  | 'a spreadsheet that is not on the list'
  | 'changes are not switched on'
  | 'a tab that cannot be named safely'
  | 'contents that do not fit the request';

const NOT_KNOWN: SheetsRefusal = 'not one of the requests the app uses';
const BAD_BODY: SheetsRefusal = 'contents that do not fit the request';

const ID = '([A-Za-z0-9_-]{10,128})';
/** What `encodeStrict` can produce: every other character has a code. A slash is not among them, so this is always one part of a path. */
const CODED = "((?:[A-Za-z0-9_.~-]|%[0-9A-F]{2})+)";
const TITLES = new RegExp(`^/v4/spreadsheets/${ID}\\?fields=${CODED}$`);
const READ = new RegExp(`^/v4/spreadsheets/${ID}/values:batchGet\\?majorDimension=ROWS&valueRenderOption=(?:FORMATTED_VALUE|FORMULA)((?:&ranges=(?:[A-Za-z0-9_.~-]|%[0-9A-F]{2})+)+)$`);
const CHANGE = new RegExp(`^/v4/spreadsheets/${ID}/values/${CODED}\\?valueInputOption=RAW$`);
const APPEND = new RegExp(`^/v4/spreadsheets/${ID}/values/${CODED}:append\\?valueInputOption=RAW&insertDataOption=INSERT_ROWS$`);

/** A range out of an address: decoded once, and only when writing it down again gives the very same characters. */
function rangeIn(coded: string): CellRange | null {
  let text: string;
  try {
    text = decodeURIComponent(coded);
  } catch {
    return null;
  }
  return encodeStrict(text) === coded ? parseRange(text) : null;
}

/** An empty text would clear a cell, and clearing is not something this connection can do: `null` leaves a cell as it is. */
const Values = z.strictObject({
  majorDimension: z.literal('ROWS'),
  values: z.array(z.array(z.union([z.null(), z.boolean(), z.number(), z.string().min(1).max(SHEETS_MAX_CELL_CHARS)]))).min(1),
});

function valuesIn(body: Uint8Array | undefined): z.infer<typeof Values>['values'] | null {
  if (body === undefined) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    const parsed = Values.safeParse(JSON.parse(text));
    // Written again it has to be the same text: a key given twice or an odd spelling has two readings, and only one was checked.
    return parsed.success && valuesBody(parsed.data.values) === text ? parsed.data.values : null;
  } catch {
    return null;
  }
}

function headersFit(request: Pick<BrokerFetchRequest, 'headers' | 'method'>, handle: string): boolean {
  const expected: Record<string, string> = { authorization: `Bearer ${handle}`, accept: 'application/json', ...(request.method === 'GET' ? {} : { 'content-type': 'application/json' }) };
  const given = Object.entries(request.headers);
  // Exactly these: one that says "take this POST for something else" would turn a request that was checked into another.
  return given.length === Object.keys(expected).length && given.every(([name, value]) => Object.hasOwn(expected, name) && expected[name] === value);
}

export interface SheetsGuardFor {
  connectorId: string;
  botId: string;
  /** Read at the moment of the request. */
  settings(): Settings;
  /** Whether the sign-in the token came from still stands: a handle ends with it, and not when its ten minutes are over. */
  signedIn(): boolean;
}

/** Null when the request may go out with the token in it, or why it may not. The origin was checked before this. */
export function sheetsRefusal(request: Pick<BrokerFetchRequest, 'url' | 'method' | 'headers' | 'body'>, handle: string, who: SheetsGuardFor): SheetsRefusal | null {
  const settings = who.settings();
  const connector = settings.connectors.find((entry): entry is GoogleSheetsConnector => entry.id === who.connectorId && entry.kind === 'google-sheets');
  if (connector === undefined || !connector.enabled) return 'the connection is gone or switched off';
  if (!who.signedIn()) return 'the sign-in has ended';
  const tools = new Set(findBot(settings, who.botId)?.tools ?? []);
  const has = (operation: string): boolean => sheetsOperations(connector).includes(operation) && tools.has(connectorToolName(connector.id, operation));
  if (!sheetsOperations(connector).some(has)) return 'not a tool of this bot';
  if (!headersFit(request, handle)) return 'a header the app does not send';

  // The address has to be written the one way there is, so that what is checked here is what is sent.
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return NOT_KNOWN;
  }
  if (url.href !== request.url || url.hash !== '' || !request.url.startsWith(`${url.origin}/v4/`)) return NOT_KNOWN;
  const rest = request.url.slice(url.origin.length);

  const listed = (id: string | undefined): boolean => SpreadsheetId.safeParse(id).success && connector.spreadsheets.some((entry) => entry.id === id);
  const elsewhere: SheetsRefusal = 'a spreadsheet that is not on the list';

  if (request.method === 'GET') {
    if (request.body !== undefined) return BAD_BODY;
    const titles = TITLES.exec(rest);
    if (titles !== null) return titles[2] !== encodeStrict(SPREADSHEET_FIELDS) ? NOT_KNOWN : listed(titles[1]) ? null : elsewhere;
    const read = READ.exec(rest);
    if (read === null) return NOT_KNOWN;
    if (!listed(read[1])) return elsewhere;
    const ranges = (read[2] ?? '').split('&ranges=').slice(1).map(rangeIn);
    if (ranges.length > SHEETS_MAX_READ_RANGES) return NOT_KNOWN;
    return ranges.every((range) => range !== null && tabCanBeNamed(range.tab)) ? null : 'a tab that cannot be named safely';
  }

  const adds = request.method === 'POST';
  if (!adds && request.method !== 'PUT') return NOT_KNOWN;
  const change = (adds ? APPEND : CHANGE).exec(rest);
  if (change === null) return NOT_KNOWN;
  if (!listed(change[1])) return elsewhere;
  if (!connector.allowChanges) return 'changes are not switched on';
  if (!has(adds ? SHEETS_TOOL_ADD_ROWS : SHEETS_TOOL_CHANGE_CELLS)) return 'not a tool of this bot';
  const range = rangeIn(change[2] ?? '');
  if (range === null) return NOT_KNOWN;
  if (!tabCanBeChanged(range.tab)) return 'a tab that cannot be named safely';

  const values = valuesIn(request.body);
  const width = range.right - range.left + 1;
  if (values === null || values.some((row) => row.length !== width)) return BAD_BODY;
  const filled = values.flat().filter((value) => value !== null).length;
  if (adds) return range.top === 1 && range.bottom === 1 && values.length <= SHEETS_MAX_ADDED_ROWS && values.every((row) => row.some((value) => value !== null)) ? null : BAD_BODY;
  const height = range.bottom - range.top + 1;
  return values.length === height && width * height <= SHEETS_MAX_CHANGE_AREA && filled >= 1 && filled <= SHEETS_MAX_CHANGED_CELLS ? null : BAD_BODY;
}
