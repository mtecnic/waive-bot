import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for Google Sheets on this computer. How it answers was read
 * from Google's own description of the interface (Sheets API v4, revision
 * 20261216): the field mask of `spreadsheets.get`; `values.batchGet` with one
 * ValueRange per range, in order, and "empty trailing rows and columns"
 * left out; `values.update`, where "null values will be skipped" and an empty
 * string clears; and `values.append`, which looks for the table in the range
 * and writes after its last row. An error is `{error: {code, message,
 * status}}`. Where the description leaves something open (which rows make
 * a table, the exact code for a tab that does not exist) this is a guess, and
 * no more than that.
 */

export type MockValue = string | number | boolean;
/** A plain content, or a number or formula with what is displayed for it. */
export type MockCell = MockValue | null | { holds: string | number; shown: string };

export interface MockTab {
  title: string;
  cells: MockCell[][];
  rows?: number;
  columns?: number;
  hidden?: boolean;
  /** A tab without cells: a chart on a page of its own. */
  chart?: boolean;
  /** Google's number for the tab. Left out: one of its own, which it keeps when it is renamed or moved. */
  id?: number;
}

export interface MockSpreadsheet {
  title: string;
  tabs: MockTab[];
}

export interface MockSheetsRequest {
  method: string;
  /** As it came, codes and all. */
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface MockSheets {
  origin: string;
  books: Record<string, MockSpreadsheet>;
  requests: MockSheetsRequest[];
  /** What a token may do; undefined is an unknown or ended one. */
  allows: (token: string) => 'read' | 'change' | undefined;
  /** Runs before a request is answered: somebody else working in the spreadsheet. The answer waits for a promise. */
  before?: (request: MockSheetsRequest) => void | Promise<void>;
  /** The next answer instead of the real one. */
  nextAnswer?: { status: number; headers?: Record<string, string>; body?: string; /** The work is done all the same: only the answer is lost. */ afterWork?: boolean };
  /** Requests that change something, as they came. */
  writes(): MockSheetsRequest[];
  close(): Promise<void>;
}

const holds = (cell: MockCell | undefined): MockValue | null => (cell === undefined || cell === null || cell === '' ? null : typeof cell === 'object' ? cell.holds : cell);
const shown = (cell: MockCell | undefined): string => (cell === undefined || cell === null ? '' : typeof cell === 'object' ? cell.shown : typeof cell === 'boolean' ? (cell ? 'TRUE' : 'FALSE') : String(cell));

const letters = (column: number): string => (column <= 26 ? '' : letters(Math.floor((column - 1) / 26))) + String.fromCharCode(65 + ((column - 1) % 26));
const number = (text: string): number => [...text].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);

class Refused extends Error {
  constructor(
    readonly code: number,
    readonly status: string,
    message: string,
  ) {
    super(message);
  }
}

/** Only the fields that were asked for, as a field mask works: `a.b,c.d.e`, lists passed through. */
function masked(value: unknown, paths: string[][]): unknown {
  if (paths.some((path) => path.length === 0)) return value;
  if (Array.isArray(value)) return value.map((entry) => masked(entry, paths));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    const below = paths.filter((path) => path[0] === key).map((path) => path.slice(1));
    if (below.length > 0) out[key] = masked(inner, below);
  }
  return out;
}

export async function startMockSheets(books: Record<string, MockSpreadsheet>): Promise<MockSheets> {
  const numbers = new WeakMap<MockTab, number>();
  let nextNumber = 0;
  const numberOf = (tab: MockTab): number => {
    if (tab.id !== undefined) return tab.id;
    if (!numbers.has(tab)) numbers.set(tab, (nextNumber += 1000));
    return numbers.get(tab) ?? 0;
  };
  const mock: MockSheets = {
    origin: '',
    books,
    requests: [],
    allows: () => 'change',
    writes: () => mock.requests.filter((request) => request.method !== 'GET'),
    close: () => Promise.resolve(),
  };

  const at = (book: MockSpreadsheet, range: string): { tab: MockTab; top: number; left: number; bottom: number; right: number; name: (top: number, left: number, bottom: number, right: number) => string } => {
    const match = /^(?:'((?:[^']|'')+)'|([^'!]+))!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
    const title = match?.[1]?.replace(/''/g, "'") ?? match?.[2];
    const tab = book.tabs.find((entry) => entry.title === title && entry.chart !== true);
    if (match === null || tab === undefined) throw new Refused(400, 'INVALID_ARGUMENT', `Unable to parse range: ${range}`);
    const written = /^[A-Za-z0-9_]+$/.test(tab.title) ? tab.title : `'${tab.title.replace(/'/g, "''")}'`;
    return {
      tab,
      left: number(match[3] ?? ''),
      top: Number(match[4]),
      right: number(match[5] ?? ''),
      bottom: Number(match[6]),
      name: (top, left, bottom, right) => `${written}!${letters(left)}${String(top)}${top === bottom && left === right ? '' : `:${letters(right)}${String(bottom)}`}`,
    };
  };

  const answer = (request: MockSheetsRequest): unknown => {
    const url = new URL(request.url, 'http://sheets');
    const token = /^Bearer (.+)$/.exec(request.headers['authorization'] ?? '')?.[1] ?? '';
    const may = mock.allows(token);
    if (may === undefined) throw new Refused(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
    const [, id = '', rest = ''] = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(url.pathname) ?? [];
    const book = mock.books[id];
    if (book === undefined) throw new Refused(404, 'NOT_FOUND', 'Requested entity was not found.');

    if (request.method === 'GET' && rest === '') {
      const all = {
        spreadsheetId: id,
        properties: { title: book.title, locale: 'en_GB', timeZone: 'Europe/Amsterdam' },
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        sheets: book.tabs.map((tab, index) => ({
          properties: {
            sheetId: numberOf(tab),
            title: tab.title,
            index,
            sheetType: tab.chart === true ? 'OBJECT' : 'GRID',
            ...(tab.hidden === true ? { hidden: true } : {}),
            ...(tab.chart === true ? {} : { gridProperties: { rowCount: tab.rows ?? Math.max(1000, tab.cells.length), columnCount: tab.columns ?? 26 } }),
          },
        })),
      };
      const fields = url.searchParams.get('fields');
      return fields === null ? all : masked(all, fields.split(',').map((path) => path.split('.')));
    }

    if (request.method === 'GET' && rest === '/values:batchGet') {
      const render = url.searchParams.get('valueRenderOption') ?? 'FORMATTED_VALUE';
      return {
        spreadsheetId: id,
        valueRanges: url.searchParams.getAll('ranges').map((text) => {
          const { tab, top, left, bottom, right, name } = at(book, text);
          if (top > (tab.rows ?? 1000) || right > (tab.columns ?? 26)) throw new Refused(400, 'INVALID_ARGUMENT', `Range (${text}) exceeds grid limits.`);
          const values = tab.cells.slice(top - 1, bottom).map((row) => {
            const cells = Array.from({ length: Math.min(right, row.length) - left + 1 }, (_, i) => (render === 'FORMULA' ? (holds(row[left - 1 + i]) ?? '') : shown(row[left - 1 + i])));
            while (cells.length > 0 && cells.at(-1) === '') cells.pop();
            return cells;
          });
          while (values.length > 0 && values.at(-1)?.length === 0) values.pop();
          return { range: name(top, left, bottom, right), majorDimension: 'ROWS', ...(values.length > 0 ? { values } : {}) };
        }),
      };
    }

    const change = /^\/values\/([^/:]+?)(:append)?$/.exec(rest);
    if (change === null || (request.method !== 'PUT' && request.method !== 'POST') || (request.method === 'POST') !== (change[2] !== undefined)) throw new Refused(404, 'NOT_FOUND', 'Not found.');
    if (may !== 'change') throw new Refused(403, 'PERMISSION_DENIED', 'Request had insufficient authentication scopes.');
    if (url.searchParams.get('valueInputOption') !== 'RAW') throw new Refused(400, 'INVALID_ARGUMENT', "'valueInputOption' is required but not specified");
    const { tab, top, left, bottom, right, name } = at(book, decodeURIComponent(change[1] ?? ''));
    const { values } = JSON.parse(request.body) as { values: (MockValue | null)[][] };
    const write = (row: number, given: (MockValue | null)[]): number => {
      while (tab.cells.length < row) tab.cells.push([]);
      const cells = tab.cells[row - 1] as MockCell[];
      given.forEach((value, i) => {
        while (cells.length < left + i) cells.push(null);
        // "Null values will be skipped"; an empty string empties the cell. RAW: a text that begins with "=" stays a text.
        if (value !== null) cells[left - 1 + i] = value === '' ? null : typeof value === 'string' && value.startsWith('=') ? { holds: `'${value}`, shown: value } : value;
      });
      return given.filter((value) => value !== null).length;
    };
    if (change[2] === undefined) {
      if (values.length > bottom - top + 1 || values.some((row) => row.length > right - left + 1)) throw new Refused(400, 'INVALID_ARGUMENT', 'Requested writing within range, but tried writing beyond it.');
      const updatedCells = values.reduce((sum, row, i) => sum + write(top + i, row), 0);
      return { spreadsheetId: id, updatedRange: name(top, left, bottom, right), updatedRows: values.length, updatedColumns: right - left + 1, updatedCells };
    }
    // The table: from the row of the range down to the last row before one that is empty in all of its columns.
    let last = top;
    while ((tab.cells[last] ?? []).slice(left - 1, right).some((cell) => holds(cell) !== null)) last += 1;
    tab.cells.splice(last, 0, ...values.map((): MockCell[] => []));
    if (tab.rows !== undefined) tab.rows += values.length;
    const updatedCells = values.reduce((sum, row, i) => sum + write(last + 1 + i, row), 0);
    return {
      spreadsheetId: id,
      tableRange: name(top, left, last, right),
      updates: { spreadsheetId: id, updatedRange: name(last + 1, left, last + values.length, right), updatedRows: values.length, updatedColumns: right - left + 1, updatedCells },
    };
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const respond = async (): Promise<void> => {
      const request: MockSheetsRequest = { method: req.method ?? '', url: req.url ?? '/', headers: Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, String(value)])), body: Buffer.concat(chunks).toString('utf8') };
      mock.requests.push(request);
      await mock.before?.(request);
      const send = (status: number, body: string, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json; charset=UTF-8', ...headers });
        res.end(body);
      };
      const instead = mock.nextAnswer;
      delete mock.nextAnswer;
      if (instead !== undefined && instead.afterWork !== true) return send(instead.status, instead.body ?? '{}', instead.headers);
      try {
        const done = answer(request);
        if (instead !== undefined) return send(instead.status, instead.body ?? '{}', instead.headers);
        send(200, JSON.stringify(done));
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        send(err.code, JSON.stringify({ error: { code: err.code, message: err.message, status: err.status } }));
      }
    };
    req.on('end', () => void respond());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mock.origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  mock.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return mock;
}
