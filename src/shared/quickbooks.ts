import type { QuickBooksConnector } from './connectors';
import { encodeStrict } from './url';

/**
 * QuickBooks Online: the fixed facts of the ready-made connection, and the
 * one way each of its requests is written. Read from Intuit's own
 * documentation of the Accounting API (minor version 75, December 2026).
 *
 * The app uses three kinds of request and no others, all of them GET: a
 * search in one of four lists, one entry of such a list, and four reports.
 * Intuit has no permission for reading alone in this interface: the sign-in
 * could also change the books. So what holds a bot to reading is the main
 * process, which checks every request before the token goes in. What it lets
 * through is written separately, in main/broker/quickbooksGuard.ts: the
 * builders below and that check share nothing but the names in this file.
 */

export type Books = QuickBooksConnector['books'];

/** The test company and real books are two addresses, each with keys of its own. */
export const QUICKBOOKS_ORIGINS: Readonly<Record<Books, string>> = {
  test: 'https://sandbox-quickbooks.api.intuit.com',
  real: 'https://quickbooks.api.intuit.com',
};

export const QUICKBOOKS_SIGN_IN = {
  authUrl: 'https://appcenter.intuit.com/connect/oauth2',
  tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
  revokeUrl: 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke',
} as const;

/** The one permission there is for the books. It covers changing them too; see above for what holds a bot to reading. */
export const QUICKBOOKS_SCOPE = 'com.intuit.quickbooks.accounting';

/**
 * Where Intuit sends the browser after the sign-in: a page of its own. For
 * real books it takes no address on this computer, so the owner copies the
 * address of that page, which holds the answer, and pastes it here. That
 * this works for real books has not been seen yet (docs/OAUTH_SETUP.md 13).
 */
export const QUICKBOOKS_RETURN_TO = 'https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl';

/** Where the owner registers their own app and finds its keys. */
export const QUICKBOOKS_DEVELOPER_SITE = 'https://developer.intuit.com/dashboard';

const MINOR_VERSION = '75';

/** Lists a bot can search, by the name Intuit gives one entry. */
export const BOOKS_ENTRIES = ['Customer', 'Invoice', 'Bill', 'Account'] as const;
export type BooksEntry = (typeof BOOKS_ENTRIES)[number];

/** The kinds an account can be of. */
export const ACCOUNT_KINDS = ['Asset', 'Liability', 'Equity', 'Revenue', 'Expense'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** At most this many entries come in one answer. Intuit allows 1,000; an invoice with many lines is large. */
export const BOOKS_MAX_RESULTS = 200;
/** No search goes further than this. */
export const BOOKS_LAST_START = 100_000;
/** The longest text that is searched for. */
export const BOOKS_MAX_TEXT = 100;

const at = (base: string, company: string): string => `${base}/v3/company/${company}`;

// ----- Searching -----------------------------------------------------------

/**
 * A text between quotes. An apostrophe is written the way Intuit documents
 * it. For a backslash, a control character or half of a letter there is no
 * documented way, so each stands as "%", which fits anything: such a search
 * finds more, never something else than a text.
 */
function anywhere(text: string): string {
  return `'%${text.replace(/[\\\p{Cc}\p{Cs}]/gu, '%').replaceAll("'", "\\'")}%'`;
}

interface Page {
  /** The first entry wanted, counted from 1. */
  start: number;
  max: number;
}
export interface CustomerSearch extends Page {
  text?: string | undefined;
  inactive?: boolean | undefined;
}
export interface AccountSearch extends CustomerSearch {
  kind?: AccountKind | undefined;
}
export interface PaperSearch extends Page {
  /** The number on the paper, exactly. */
  number?: string | undefined;
  /** Days written 2026-03-14, both of them included. */
  from?: string | undefined;
  to?: string | undefined;
  /** Only what is not paid in full. */
  unpaid?: boolean | undefined;
}
export interface InvoiceSearch extends PaperSearch {
  customerId?: string | undefined;
  /** Only what was due before this day. */
  dueBefore?: string | undefined;
}

const statement = (entry: BooksEntry, where: readonly (string | false | undefined)[], page: Page, order = ''): string => {
  const conditions = where.filter((part): part is string => typeof part === 'string');
  return `SELECT * FROM ${entry}${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}${order} STARTPOSITION ${String(page.start)} MAXRESULTS ${String(page.max)}`;
};

/** Without this condition only what is in use comes back. */
const ALL = 'Active IN (true, false)';
const NEWEST_FIRST = ' ORDERBY TxnDate DESC';

export function customersStatement(search: CustomerSearch): string {
  return statement('Customer', [search.inactive === true && ALL, search.text !== undefined && `DisplayName LIKE ${anywhere(search.text)}`], search);
}

export function accountsStatement(search: AccountSearch): string {
  return statement('Account', [search.inactive === true && ALL, search.text !== undefined && `Name LIKE ${anywhere(search.text)}`, search.kind !== undefined && `Classification = '${search.kind}'`], search);
}

const paper = (search: PaperSearch): (string | false)[] => [
  search.number !== undefined && `DocNumber = '${search.number.replaceAll("'", "\\'")}'`,
  search.from !== undefined && `TxnDate >= '${search.from}'`,
  search.to !== undefined && `TxnDate <= '${search.to}'`,
  search.unpaid === true && "Balance > '0'",
];

export function invoicesStatement(search: InvoiceSearch): string {
  return statement('Invoice', [search.customerId !== undefined && `CustomerRef = '${search.customerId}'`, ...paper(search), search.dueBefore !== undefined && `DueDate < '${search.dueBefore}'`], search, NEWEST_FIRST);
}

export function billsStatement(search: PaperSearch): string {
  return statement('Bill', paper(search), search, NEWEST_FIRST);
}

export function queryUrl(base: string, company: string, text: string): string {
  return `${at(base, company)}/query?query=${encodeStrict(text)}&minorversion=${MINOR_VERSION}`;
}

// ----- One entry -----------------------------------------------------------

/** An entry's number, and the number of a paper as it may be searched for: nothing in them can end the quotes. */
export const BOOKS_ID = /^\d{1,20}$/;
export const PAPER_NUMBER = /^[^\\%\p{Cc}\p{Cs}]{1,40}$/u;

export function entryUrl(base: string, company: string, entry: BooksEntry, id: string): string {
  return `${at(base, company)}/${entry.toLowerCase()}/${id}?minorversion=${MINOR_VERSION}`;
}

// ----- Reports -------------------------------------------------------------

export type BooksReport =
  | { report: 'ProfitAndLoss' | 'BalanceSheet'; from: string; to: string; basis?: 'Cash' | 'Accrual' | undefined; by: 'Total' | 'Month' | 'Quarter' }
  | { report: 'AgedReceivables' | 'AgedPayables'; on: string };

export function reportUrl(base: string, company: string, asked: BooksReport): string {
  const parts =
    'on' in asked
      ? [`report_date=${asked.on}`]
      : [`start_date=${asked.from}`, `end_date=${asked.to}`, ...(asked.basis !== undefined ? [`accounting_method=${asked.basis}`] : []), `summarize_column_by=${asked.by}`];
  return `${at(base, company)}/reports/${asked.report}?${[...parts, `minorversion=${MINOR_VERSION}`].join('&')}`;
}

/** What the company is called. Asked by the main process itself, once, right after a sign-in; never let through for a bot. */
export function companyUrl(base: string, company: string): string {
  return `${at(base, company)}/companyinfo/${company}?minorversion=${MINOR_VERSION}`;
}

/** A day that exists, written 2026-03-14. */
export function isDay(text: string): boolean {
  if (!/^(?:19|20)\d{2}-\d{2}-\d{2}$/.test(text)) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}
