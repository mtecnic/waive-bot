import { z } from 'zod';
import { entryUrl, queryUrl, reportUrl } from '../../../shared/quickbooks';
import type { BooksEntry, BooksReport } from '../../../shared/quickbooks';

/**
 * The three kinds of request this connection makes, all of them reading, and
 * what comes back, as plain data. Every request goes through the main
 * process: what this process holds is a handle, and the main process checks
 * the whole request before it puts the token in
 * (main/broker/quickbooksGuard.ts). So a request is written in exactly the
 * form that check knows, and an address is never put together anywhere else.
 */

/** Why there is no answer to work with. */
export type BooksProblem =
  | { why: 'not-allowed' | 'cancelled' | 'timeout' | 'connection' | 'too-large' | 'unreadable' }
  /** `code`: the number Intuit gives a fault. Never its words: they repeat what was asked. */
  | { why: 'status'; status: number; code?: string };
/** `short`: QuickBooks says that it sent more entries than arrived. */
export type BooksAnswer<T> = { ok: true; value: T; short?: true } | { ok: false; problem: BooksProblem };

const Text = z.string().catch('');
/** An amount comes as a number. One written out as a text is the same amount; anything else is none, which is not the same as zero. */
const Amount = z.union([z.number(), z.string().regex(/^-?\d{1,15}(?:\.\d{1,10})?$/).transform(Number)]).nullable().catch(null);
const Named = z.object({ value: Text, name: Text }).partial().nullable().catch(null);

const Address = z.object({ Line1: Text, Line2: Text, City: Text, CountrySubDivisionCode: Text, PostalCode: Text, Country: Text }).partial().nullable().catch(null);

export const Customer = z.object({
  Id: z.string(),
  DisplayName: Text.optional(),
  CompanyName: Text.optional(),
  PrimaryEmailAddr: z.object({ Address: Text }).partial().nullable().catch(null).optional(),
  PrimaryPhone: z.object({ FreeFormNumber: Text }).partial().nullable().catch(null).optional(),
  BillAddr: Address.optional(),
  Balance: Amount.optional(),
  /** With what the customers and projects kept under this one owe. */
  BalanceWithJobs: Amount.optional(),
  CurrencyRef: Named.optional(),
  Active: z.boolean().catch(true).optional(),
  Notes: Text.optional(),
});
export type Customer = z.infer<typeof Customer>;

export const Account = z.object({
  Id: z.string(),
  Name: Text.optional(),
  FullyQualifiedName: Text.optional(),
  AcctNum: Text.optional(),
  Classification: Text.optional(),
  AccountType: Text.optional(),
  AccountSubType: Text.optional(),
  CurrentBalance: Amount.optional(),
  CurrentBalanceWithSubAccounts: Amount.optional(),
  CurrencyRef: Named.optional(),
  Active: z.boolean().catch(true).optional(),
  Description: Text.optional(),
});
export type Account = z.infer<typeof Account>;

const Line = z.object({
  Description: Text.optional(),
  Amount: Amount.optional(),
  DetailType: Text.optional(),
  SalesItemLineDetail: z.object({ ItemRef: Named, Qty: Amount, UnitPrice: Amount }).partial().nullable().catch(null).optional(),
  ItemBasedExpenseLineDetail: z.object({ ItemRef: Named, Qty: Amount, UnitPrice: Amount }).partial().nullable().catch(null).optional(),
  AccountBasedExpenseLineDetail: z.object({ AccountRef: Named }).partial().nullable().catch(null).optional(),
});
export type Line = z.infer<typeof Line>;

/** An invoice or a bill. */
export const Paper = z.object({
  Id: z.string(),
  DocNumber: Text.optional(),
  TxnDate: Text.optional(),
  DueDate: Text.optional(),
  CustomerRef: Named.optional(),
  VendorRef: Named.optional(),
  TotalAmt: Amount.optional(),
  Balance: Amount.optional(),
  CurrencyRef: Named.optional(),
  PrivateNote: Text.optional(),
  CustomerMemo: z.object({ value: Text }).partial().nullable().catch(null).optional(),
  EmailStatus: Text.optional(),
  TxnTaxDetail: z.object({ TotalTax: Amount }).partial().nullable().catch(null).optional(),
  /** Null, for all of them or for one: there is something, and it could not be read. */
  Line: z.array(Line.nullable().catch(null)).nullable().catch(null).optional(),
});
export type Paper = z.infer<typeof Paper>;

/** Stands where a report has something this app cannot make out. A gap would be read as "nothing". */
const NOT_READ = '(could not be read)';
const Cells = z
  .array(
    z
      .object({ value: z.union([z.string(), z.number().transform(String), z.null().transform(() => '')]).catch(NOT_READ) })
      .partial()
      .catch({ value: NOT_READ }),
  )
  .catch([{ value: NOT_READ }]);
export interface ReportRow {
  Header?: { ColData?: { value?: string | undefined }[] | undefined } | undefined;
  ColData?: { value?: string | undefined }[] | undefined;
  Rows?: { Row?: ReportRow[] | undefined } | undefined;
  Summary?: { ColData?: { value?: string | undefined }[] | undefined } | undefined;
}
const Row: z.ZodType<ReportRow> = z.lazy(() =>
  z.object({
    Header: z.object({ ColData: Cells.optional() }).optional(),
    ColData: Cells.optional(),
    Rows: z.object({ Row: z.array(Row).optional() }).optional(),
    Summary: z.object({ ColData: Cells.optional() }).optional(),
  }),
);
const Report = z.object({
  // Every report has a heading, one without data too. An answer without it is no report, and no "nothing in the books".
  Header: z.object({ ReportName: z.string() }).and(z.object({ ReportBasis: Text, StartPeriod: Text, EndPeriod: Text, Currency: Text, Option: z.array(z.object({ Name: Text, Value: Text }).partial()).catch([]) }).partial()),
  Columns: z.object({ Column: z.array(z.object({ ColTitle: Text }).partial()).default([]) }).default({ Column: [] }),
  Rows: z.object({ Row: z.array(Row).default([]) }).default({ Row: [] }),
});
export type Report = z.infer<typeof Report>;

const SHAPES = { Customer, Account, Invoice: Paper, Bill: Paper } as const;
type Shape<E extends BooksEntry> = z.infer<(typeof SHAPES)[E]>;

export interface BooksClient {
  search<E extends BooksEntry>(entry: E, statement: string): Promise<BooksAnswer<Shape<E>[]>>;
  open<E extends BooksEntry>(entry: E, id: string): Promise<BooksAnswer<Shape<E>>>;
  report(asked: BooksReport): Promise<BooksAnswer<Report>>;
}

/** Intuit itself gives up on a request after 45 seconds. */
const TIMEOUT_MS = 50_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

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

const FaultCode = z.object({ code: z.coerce.string().regex(/^\d{1,8}$/) });
const partOf = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined);

/**
 * A fault can stand at the top of an answer or inside the answer to a search, and with a search also under status
 * 200. That there is one is enough, however it is made up and whichever of Intuit's two spellings it has.
 */
function faultIn(json: unknown): { code?: string } | null {
  for (const place of [json, partOf(json, 'QueryResponse')]) {
    const fault = partOf(place, 'Fault') ?? partOf(place, 'fault');
    if (fault === undefined || fault === null) continue;
    const errors = partOf(fault, 'Error') ?? partOf(fault, 'error');
    const code = FaultCode.safeParse(Array.isArray(errors) ? errors[0] : errors);
    return code.success ? { code: code.data.code } : {};
  }
  return null;
}

/** What an answer to a search has beside the entries themselves. */
const COUNTS: ReadonlySet<string> = new Set(['startPosition', 'maxResults', 'totalCount']);

/**
 * With nothing found the list is not empty but missing, and nothing else says that there would have been something.
 * Past the end of a list, how many there are in all is no contradiction.
 */
const foundNothing = (reply: Record<string, unknown>, start: number): boolean => {
  const { maxResults: sent, totalCount: all } = reply;
  return Object.keys(reply).every((name) => COUNTS.has(name)) && (sent === undefined || sent === 0) && (all === undefined || all === 0 || (typeof all === 'number' && all < start));
};

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function createBooksClient(options: { base: string; company: string; handle: string; fetch: typeof fetch; signal: AbortSignal; timeoutMs?: number }): BooksClient {
  const { base, company, handle, signal } = options;

  const get = async <T>(url: string, schema: z.ZodType<T>): Promise<BooksAnswer<T>> => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
    const failed = (problem: BooksProblem): BooksAnswer<T> => ({ ok: false, problem });
    let res: Response;
    let text: string;
    try {
      res = await options.fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${handle}`, accept: 'application/json' },
        // Never followed: the token belongs to one address.
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
      });
      text = await readCapped(res);
    } catch (err) {
      if (signal.aborted) return failed({ why: 'cancelled' });
      if (err instanceof TooLarge) return failed({ why: 'too-large' });
      const kind = typeof err === 'object' && err !== null && 'brokerError' in err ? err.brokerError : undefined;
      if (kind === 'refused-destination' || kind === 'no-handle' || kind === 'unavailable') return failed({ why: 'not-allowed' });
      return failed({ why: timeout.aborted || kind === 'timeout' ? 'timeout' : 'connection' });
    }
    const json = parse(text);
    const fault = faultIn(json);
    // A fault under status 200 is a refused request, and is never taken for "nothing found".
    if (res.status !== 200 || fault !== null) return failed({ why: 'status', status: res.status === 200 ? 400 : res.status, ...fault });
    try {
      const parsed = schema.safeParse(json);
      return parsed.success ? { ok: true, value: parsed.data } : failed({ why: 'unreadable' });
    } catch {
      // Nested deeper than can be walked through.
      return failed({ why: 'unreadable' });
    }
  };

  return {
    async search(entry, statement) {
      const found = await get(queryUrl(base, company, statement), z.object({ QueryResponse: z.record(z.string(), z.unknown()) }));
      if (!found.ok) return found;
      const reply = found.value.QueryResponse;
      const start = Number(/ STARTPOSITION (\d+)/.exec(statement)?.[1] ?? '1');
      const list = z.array(SHAPES[entry]).safeParse(foundNothing(reply, start) ? [] : reply[entry]);
      const sent = reply['maxResults'];
      const short = list.success && typeof sent === 'number' && sent > list.data.length;
      // An empty list that is said to hold something is no "nothing found".
      if (!list.success || (short && list.data.length === 0)) return { ok: false, problem: { why: 'unreadable' } };
      return { ok: true, value: list.data as Shape<typeof entry>[], ...(short ? { short } : {}) };
    },
    async open(entry, id) {
      const found = await get(entryUrl(base, company, entry, id), z.record(z.string(), z.unknown()));
      if (!found.ok) return found;
      const one = SHAPES[entry].safeParse(found.value[entry]);
      return one.success && one.data.Id === id ? { ok: true, value: one.data as Shape<typeof entry> } : { ok: false, problem: { why: 'unreadable' } };
    },
    report: (asked) => get(reportUrl(base, company, asked), Report),
  };
}
