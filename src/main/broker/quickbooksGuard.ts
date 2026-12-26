import type { QuickBooksConnector } from '../../shared/connectors';
import { connectorToolName, QUICKBOOKS_TOOL_ACCOUNTS, QUICKBOOKS_TOOL_BILLS, QUICKBOOKS_TOOL_CUSTOMERS, QUICKBOOKS_TOOL_INVOICES, QUICKBOOKS_TOOL_OPEN, QUICKBOOKS_TOOL_REPORT } from '../../shared/connectorTools';
import type { BrokerFetchRequest } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import { findBot } from '../../shared/settings';
import { encodeStrict } from '../../shared/url';

/**
 * What the sign-in of a QuickBooks connection may be used for, checked in
 * the main process for every single request.
 *
 * Intuit has one permission for the books, and it covers changing and
 * deleting as well as reading, in every company the sign-in is for. So the
 * promise "reading only, this company only" is kept here and nowhere else.
 * The agent host holds a handle; a request with it leaves this computer only
 * when it is one of the few the app itself makes: a GET without a body, for
 * the company the owner signed in to, that searches customers, invoices,
 * bills or accounts, opens one of them, or runs one of four reports, by a
 * bot that has the tool for it.
 *
 * Nothing is repaired or read generously. The address has to be written
 * character for character the way the app writes it, and a search has to be
 * made of the parts below and nothing else, so that what is checked here is
 * what Intuit is sent. The settings are read at the moment of the request:
 * switching the connection off, taking a tool from the bot or signing out
 * count at once.
 */

/** Why a request was refused, for the activity log. Fixed words: nothing from the request is repeated. */
export type QuickBooksRefusal =
  | 'the connection is gone or switched off'
  | 'the sign-in has ended'
  | 'not a tool of this bot'
  | 'not one of the requests the app uses'
  | 'a header the app does not send'
  | 'another company than the one signed in to'
  | 'not a request that only reads'
  | 'not one of the searches the app makes';

const NOT_KNOWN: QuickBooksRefusal = 'not one of the requests the app uses';
const NOT_A_SEARCH: QuickBooksRefusal = 'not one of the searches the app makes';

const VERSION = 'minorversion=75';
/** What `encodeStrict` can produce. No slash, question mark, ampersand or plus sign among them, so this is always one value. */
const CODED = '((?:[A-Za-z0-9_.~-]|%[0-9A-F]{2})+)';
const COMPANY = /^\/v3\/company\/(\d{1,32})\/(.+)$/;
const SEARCH = new RegExp(`^query\\?query=${CODED}&${VERSION}$`);
const ENTRY = new RegExp(`^(?:customer|invoice|bill|account)/\\d{1,20}\\?${VERSION}$`);

const DAY = '(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])';
const REPORTS = [
  new RegExp(`^reports/(?:ProfitAndLoss|BalanceSheet)\\?start_date=${DAY}&end_date=${DAY}(?:&accounting_method=(?:Cash|Accrual))?&summarize_column_by=(?:Total|Month|Quarter)&${VERSION}$`),
  new RegExp(`^reports/(?:AgedReceivables|AgedPayables)\\?report_date=${DAY}&${VERSION}$`),
];

/** What stands between two quotes: an apostrophe only as \', and no other backslash, so nothing in it can end the quotes. */
const TEXT = "(?:[^'\\\\\\p{Cc}\\p{Cs}]|\\\\'){1,100}";
const condition = (form: string): RegExp => new RegExp(`^${form}`, 'u');
const ALL = condition('Active IN \\(true, false\\)');
const PAPER = [condition(`DocNumber = '${TEXT}'`), condition(`TxnDate >= '${DAY}'`), condition(`TxnDate <= '${DAY}'`), condition("Balance > '0'")];
const PAGE = / STARTPOSITION [1-9]\d{0,5} MAXRESULTS (?:200|1\d\d|[1-9]\d?)$/;

/** The four lists: what may be asked of each, in the order it is asked in, and the tool it belongs to. */
const SEARCHES: readonly { tool: string; list: string; conditions: readonly RegExp[]; order: string }[] = [
  { tool: QUICKBOOKS_TOOL_CUSTOMERS, list: 'Customer', conditions: [ALL, condition(`DisplayName LIKE '%${TEXT}%'`)], order: '' },
  { tool: QUICKBOOKS_TOOL_ACCOUNTS, list: 'Account', conditions: [ALL, condition(`Name LIKE '%${TEXT}%'`), condition("Classification = '(?:Asset|Liability|Equity|Revenue|Expense)'")], order: '' },
  { tool: QUICKBOOKS_TOOL_INVOICES, list: 'Invoice', conditions: [condition("CustomerRef = '\\d{1,20}'"), ...PAPER, condition(`DueDate < '${DAY}'`)], order: ' ORDERBY TxnDate DESC' },
  { tool: QUICKBOOKS_TOOL_BILLS, list: 'Bill', conditions: PAPER, order: ' ORDERBY TxnDate DESC' },
];

/** The tool a search belongs to, or null when it is not one the app makes. Read from the left, and every character has to be accounted for. */
function toolOfSearch(text: string): string | null {
  for (const { tool, list, conditions, order } of SEARCHES) {
    const head = `SELECT * FROM ${list}`;
    if (!text.startsWith(`${head} `)) continue;
    let rest = text.slice(head.length);
    let joined = ' WHERE ';
    for (const form of conditions) {
      const found = rest.startsWith(joined) ? form.exec(rest.slice(joined.length)) : null;
      if (found === null) continue;
      rest = rest.slice(joined.length + found[0].length);
      joined = ' AND ';
    }
    const page = PAGE.exec(rest);
    return page !== null && rest === `${order}${page[0]}` ? tool : null;
  }
  return null;
}

/** Decoded once, and only when writing it down again gives the very same characters. */
function decoded(coded: string): string | null {
  try {
    const text = decodeURIComponent(coded);
    return encodeStrict(text) === coded ? text : null;
  } catch {
    return null;
  }
}

export interface QuickBooksGuardFor {
  connectorId: string;
  botId: string;
  /** Read at the moment of the request. */
  settings(): Settings;
  /** The company of the sign-in the token came from, or null when that sign-in does not stand any more. */
  company(): string | null;
}

/** Null when the request may go out with the token in it, or why it may not. The origin was checked before this. */
export function quickbooksRefusal(request: Pick<BrokerFetchRequest, 'url' | 'method' | 'headers' | 'body'>, handle: string, who: QuickBooksGuardFor): QuickBooksRefusal | null {
  const settings = who.settings();
  const connector = settings.connectors.find((entry): entry is QuickBooksConnector => entry.id === who.connectorId && entry.kind === 'quickbooks');
  if (connector === undefined || !connector.enabled) return 'the connection is gone or switched off';
  const company = who.company();
  if (company === null) return 'the sign-in has ended';
  // First of all, whatever else is wrong with it: here a POST creates, changes or deletes.
  if (request.method !== 'GET' || request.body !== undefined) return 'not a request that only reads';
  // Exactly these two: another header could turn a request that was checked into one that was not.
  const expected: Readonly<Record<string, string>> = { authorization: `Bearer ${handle}`, accept: 'application/json' };
  const given = Object.entries(request.headers);
  if (given.length !== Object.keys(expected).length || !given.every(([name, value]) => Object.hasOwn(expected, name) && expected[name] === value)) return 'a header the app does not send';

  // The address has to be written the one way there is, so that what is checked here is what is sent.
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return NOT_KNOWN;
  }
  if (url.href !== request.url || url.hash !== '' || !request.url.startsWith(`${url.origin}/v3/`)) return NOT_KNOWN;
  const [, asked, rest = ''] = COMPANY.exec(request.url.slice(url.origin.length)) ?? [];
  if (asked === undefined) return NOT_KNOWN;
  if (asked !== company) return 'another company than the one signed in to';

  const tools = new Set(findBot(settings, who.botId)?.tools ?? []);
  const only = (tool: string): QuickBooksRefusal | null => (tools.has(connectorToolName(connector.id, tool)) ? null : 'not a tool of this bot');
  if (ENTRY.test(rest)) return only(QUICKBOOKS_TOOL_OPEN);
  if (REPORTS.some((form) => form.test(rest))) return only(QUICKBOOKS_TOOL_REPORT);
  const search = SEARCH.exec(rest);
  if (search === null) return NOT_KNOWN;
  const text = decoded(search[1] ?? '');
  const tool = text === null ? null : toolOfSearch(text);
  return tool === null ? NOT_A_SEARCH : only(tool);
}
