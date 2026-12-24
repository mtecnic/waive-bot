import { z } from 'zod';
import type { SheetValue } from '../../../shared/connectors';
import { appendUrl, changeUrl, parseCorners, SHEETS_MAX_READ_RANGES, spreadsheetUrl, valuesBody, valuesUrl } from '../../../shared/googleSheets';
import type { CellRange, RenderAs } from '../../../shared/googleSheets';

/**
 * The four requests this connection makes, and what comes back, as plain
 * data. Every request goes through the main process: what this process holds
 * is a handle, and the main process checks the whole request before it puts
 * the token in (main/broker/sheetsGuard.ts). So a request is written here in
 * exactly the form that check knows, and an address is never put together
 * anywhere else.
 */

/** Why there is no answer to work with. `sent`: the request may have arrived, so a change may have been made. */
export type SheetsProblem =
  | { why: 'not-allowed' }
  | { why: 'cancelled' }
  | { why: 'timeout' | 'connection' | 'too-large' | 'unreadable'; sent: boolean }
  | { why: 'status'; status: number; retryAfterSeconds?: number };
export type SheetsAnswer<T> = { ok: true; value: T } | { ok: false; problem: SheetsProblem };

export interface SheetTab {
  /** The number Google gives a tab for as long as it exists. Its name can be given to another tab, this cannot. */
  id: number;
  name: string;
  hidden: boolean;
  /** Null for a tab that is a chart or shows data from elsewhere: it has no rows of its own. */
  grid: { rows: number; columns: number } | null;
}

/** One cell as it came: null where there is nothing. */
export type Cell = SheetValue | null;

export interface SheetsClient {
  tabs(id: string): Promise<SheetsAnswer<SheetTab[]>>;
  /** One table per range, in the order asked for. Empty rows and cells at the end are left out, as the service does. */
  values(id: string, ranges: readonly CellRange[], as: RenderAs): Promise<SheetsAnswer<Cell[][][]>>;
  change(id: string, range: CellRange, values: readonly (readonly Cell[])[]): Promise<SheetsAnswer<{ cells: number | null }>>;
  /** `landed`: the corner cells of where the rows went, when the service said. */
  append(id: string, range: CellRange, values: readonly (readonly Cell[])[]): Promise<SheetsAnswer<{ rows: number | null; landed: { left: number; top: number; bottom: number } | null }>>;
}

const TIMEOUT_MS = 30_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** Under the longest address the main process takes (shared/broker.ts), with room for its fixed part. */
const MAX_ADDRESS_CHARS = 7000;

const Description = z.object({
  sheets: z
    .array(
      z.object({
        properties: z.object({
          sheetId: z.number().int().min(0).default(0),
          title: z.string().default(''),
          index: z.number().optional(),
          hidden: z.boolean().default(false),
          sheetType: z.string().default('GRID'),
          gridProperties: z.object({ rowCount: z.number().int().min(0).default(0), columnCount: z.number().int().min(0).default(0) }).optional(),
        }),
      }),
    )
    .default([]),
});
const CellIn = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Values = z.object({ valueRanges: z.array(z.object({ values: z.array(z.array(CellIn)).default([]) })).default([]) });
const Updated = z.object({ updatedRange: z.string().optional(), updatedRows: z.number().optional(), updatedCells: z.number().optional() });
const Appended = z.object({ updates: Updated.default({}) });

class TooLarge extends Error {}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function retryAfter(res: Response): number | undefined {
  const raw = (res.headers.get('retry-after') ?? '').trim();
  return /^\d{1,6}$/.test(raw) ? Math.min(Number.parseInt(raw, 10), 86_400) : undefined;
}

/** `Stock!A14:F15` or `'My tab'!A14`: only the corners are read, whatever the tab is called. */
function cornersOf(range: string | undefined): { left: number; top: number; bottom: number } | null {
  const corners = range === undefined ? null : parseCorners(range.slice(range.lastIndexOf('!') + 1));
  return corners === null ? null : { left: corners.left, top: corners.top, bottom: corners.bottom };
}

export function createSheetsClient(options: { base: string; handle: string; fetch: typeof fetch; signal: AbortSignal; timeoutMs?: number }): SheetsClient {
  const { base, handle, signal } = options;

  const request = async <T>(method: 'GET' | 'PUT' | 'POST', url: string, schema: z.ZodType<T>, body?: string): Promise<SheetsAnswer<T>> => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
    const failed = (problem: SheetsProblem): SheetsAnswer<T> => ({ ok: false, problem });
    let res: Response;
    let text: string;
    try {
      res = await options.fetch(url, {
        method,
        headers: { authorization: `Bearer ${handle}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body } : {}),
        // Never followed: the token belongs to one address, and a change is sent once.
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
      });
      text = await readCapped(res);
    } catch (err) {
      if (signal.aborted) return failed({ why: 'cancelled' });
      if (err instanceof TooLarge) return failed({ why: 'too-large', sent: true });
      const kind = typeof err === 'object' && err !== null && 'brokerError' in err ? err.brokerError : undefined;
      if (kind === 'refused-destination' || kind === 'no-handle' || kind === 'unavailable') return failed({ why: 'not-allowed' });
      return failed({ why: timeout.aborted || kind === 'timeout' ? 'timeout' : 'connection', sent: true });
    }
    if (res.status !== 200) {
      const wait = retryAfter(res);
      return failed({ why: 'status', status: res.status, ...(wait !== undefined ? { retryAfterSeconds: wait } : {}) });
    }
    try {
      const parsed = schema.safeParse(JSON.parse(text));
      if (parsed.success) return { ok: true, value: parsed.data };
    } catch {
      /* not data: said below */
    }
    return failed({ why: 'unreadable', sent: true });
  };

  return {
    async tabs(id) {
      const answer = await request('GET', spreadsheetUrl(base, id), Description);
      if (!answer.ok) return answer;
      const sheets = answer.value.sheets.map((sheet) => sheet.properties).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      // Two tabs of one number: then a number says nothing about which tab a yes was for.
      if (new Set(sheets.map((sheet) => sheet.sheetId)).size !== sheets.length) return { ok: false, problem: { why: 'unreadable', sent: true } };
      return {
        ok: true,
        value: sheets.map((sheet) => ({
          id: sheet.sheetId,
          name: sheet.title,
          hidden: sheet.hidden,
          grid: sheet.sheetType === 'GRID' && sheet.gridProperties !== undefined ? { rows: sheet.gridProperties.rowCount, columns: sheet.gridProperties.columnCount } : null,
        })),
      };
    },

    async values(id, ranges, as) {
      const out: Cell[][][] = [];
      let from = 0;
      while (from < ranges.length) {
        // As many ranges as fit one address: a long tab name is repeated in each of them.
        let to = Math.min(ranges.length, from + SHEETS_MAX_READ_RANGES);
        while (to > from + 1 && valuesUrl(base, id, ranges.slice(from, to), as).length > MAX_ADDRESS_CHARS) to = from + Math.ceil((to - from) / 2);
        const asked = ranges.slice(from, to);
        const answer = await request('GET', valuesUrl(base, id, asked, as), Values);
        if (!answer.ok) return answer;
        // "The order of the ValueRanges is the same as the order of the requested ranges": one missing would shift the rest.
        if (answer.value.valueRanges.length !== asked.length) return { ok: false, problem: { why: 'unreadable', sent: true } };
        out.push(...answer.value.valueRanges.map((range) => range.values));
        from = to;
      }
      return { ok: true, value: out };
    },

    async change(id, range, values) {
      const answer = await request('PUT', changeUrl(base, id, range), Updated, valuesBody(values));
      return answer.ok ? { ok: true, value: { cells: answer.value.updatedCells ?? null } } : answer;
    },

    async append(id, range, values) {
      const answer = await request('POST', appendUrl(base, id, range), Appended, valuesBody(values));
      return answer.ok ? { ok: true, value: { rows: answer.value.updates.updatedRows ?? null, landed: cornersOf(answer.value.updates.updatedRange) } } : answer;
    },
  };
}
