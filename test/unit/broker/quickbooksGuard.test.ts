/**
 * What the token of a QuickBooks connection may be used for, as the main
 * process enforces it. Every case goes through the real broker with a real
 * server behind it, so "refused" means that the request never left: the
 * agent host is played by a hand-written request that no bot tool would make.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { quickbooksRefusal } from '../../../src/main/broker/quickbooksGuard';
import { isBrokerHandle } from '../../../src/shared/broker';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { connectorToolNames } from '../../../src/shared/connectorTools';
import type { BrokerFetchRequest, SecretResolveRequest } from '../../../src/shared/ipc';
import { accountsStatement, billsStatement, BOOKS_MAX_TEXT, companyUrl, customersStatement, entryUrl, invoicesStatement, queryUrl, QUICKBOOKS_ORIGINS, QUICKBOOKS_SIGN_IN, reportUrl } from '../../../src/shared/quickbooks';
import { Settings } from '../../../src/shared/settings';
import { encodeStrict } from '../../../src/shared/url';
import { ask, makeBroker, startUpstream } from './helpers';
import type { Upstream, World } from './helpers';

const COMPANY = '9130350000000001';
const ANOTHER = '9130350000000002';
const TOKEN = 'canary-quickbooks-token-83d1';
const TOOLS = ['find_customers', 'find_invoices', 'find_bills', 'find_accounts', 'open', 'report'].map((tool) => `quickbooks__${tool}`);

function settings(over: Record<string, unknown> = {}, tools: string[] = TOOLS): Settings {
  return Settings.parse({
    connectors: [{ kind: 'quickbooks', id: 'quickbooks', name: 'QuickBooks', clientId: 'made-up-client', ...over }],
    bots: [{ id: 'assistant', name: 'Assistant', tools }],
  });
}

let up: Upstream;
let world: World;
let current: Settings;
/** The company of the sign-in that stands, or null once it has ended. */
let company: string | null;
let handle: string;

beforeAll(async () => {
  up = await startUpstream();
});
afterAll(() => up.close());
beforeEach(() => {
  up.seen.length = 0;
  current = settings();
  company = COMPANY;
  world = makeBroker({ settings: () => current, hostOverrides: { quickbooksApiBase: up.origin }, quickbooksCompany: (id, token) => (id === 'quickbooks' && token === TOKEN ? company : null) });
  handle = wrapped(world).oauth?.accessToken ?? '';
});

const wrapped = (of: World): ConnectorCredential => {
  const asked: SecretResolveRequest = { type: 'secret.resolve', requestId: 's', scope: 'connector', connectorId: 'quickbooks', botId: 'assistant', via: 'broker' };
  return JSON.parse(of.broker.wrap(asked, JSON.stringify({ oauth: { accessToken: TOKEN, expiresAt: '2026-06-01T10:00:00Z', company: COMPANY } }), current) ?? '{}') as ConnectorCredential;
};

interface Attempt {
  method?: BrokerFetchRequest['method'];
  headers?: Record<string, string>;
  body?: string;
}

/** 'sent', or the reason the activity log gives for refusing it. */
async function attempt(url: string, { method = 'GET', headers = {}, body }: Attempt = {}): Promise<string> {
  const [seen, logged] = [up.seen.length, world.audit.length];
  const answer = await ask(world.broker, { url, method, headers: { authorization: `Bearer ${handle}`, accept: 'application/json', ...headers }, ...(body !== undefined ? { body: new TextEncoder().encode(body) } : {}) });
  if (up.seen.length > seen) return 'sent';
  expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' });
  // Every refusal is in the activity log, with the origin and never the address, the handle or the token.
  const row = world.audit.slice(logged);
  expect(row).toHaveLength(1);
  expect(row[0]).toMatchObject({ kind: 'broker', action: 'fetch', status: 'refused' });
  expect(row[0]?.resource).toMatch(/^https?:\/\/[^/]+$/);
  expect(JSON.stringify(row)).not.toContain(handle);
  expect(JSON.stringify(row)).not.toContain(TOKEN);
  return (row[0]?.detail ?? '').replace('refused destination; connector quickbooks for assistant: ', '');
}

const PAGE = { start: 1, max: 50 };
const search = (text: string): string => queryUrl(up.origin, COMPANY, text);
/** One of every kind of request the app makes, with the tool it belongs to. */
const usual = (base = up.origin, of = COMPANY): [string, string][] => [
  ['find_customers', queryUrl(base, of, customersStatement(PAGE))],
  ['find_customers', queryUrl(base, of, customersStatement({ start: 51, max: 200, text: "Amy's Bird + 100% & Söhne", inactive: true }))],
  ['find_accounts', queryUrl(base, of, accountsStatement({ ...PAGE, text: 'bank', kind: 'Asset', inactive: true }))],
  ['find_invoices', queryUrl(base, of, invoicesStatement(PAGE))],
  ['find_invoices', queryUrl(base, of, invoicesStatement({ start: 100_000, max: 1, customerId: '24', number: "A'7", from: '2026-01-01', to: '2026-12-31', unpaid: true, dueBefore: '2026-06-01' }))],
  ['find_bills', queryUrl(base, of, billsStatement({ ...PAGE, number: 'B 7/2', from: '2026-01-01', unpaid: true }))],
  ['open', entryUrl(base, of, 'Customer', '1')],
  ['open', entryUrl(base, of, 'Invoice', '130')],
  ['open', entryUrl(base, of, 'Bill', '210')],
  ['open', entryUrl(base, of, 'Account', '35')],
  ['report', reportUrl(base, of, { report: 'ProfitAndLoss', from: '2026-01-01', to: '2026-03-31', basis: 'Cash', by: 'Month' })],
  ['report', reportUrl(base, of, { report: 'BalanceSheet', from: '2026-01-01', to: '2026-03-31', by: 'Total' })],
  ['report', reportUrl(base, of, { report: 'AgedReceivables', on: '2026-06-01' })],
  ['report', reportUrl(base, of, { report: 'AgedPayables', on: '2026-06-01' })],
];

describe('the QuickBooks token: the requests there are', () => {
  it('go out with the token in them, and the host only ever held a handle', async () => {
    expect(isBrokerHandle(handle)).toBe(true);
    expect(JSON.stringify(wrapped(world))).not.toContain(TOKEN);
    expect(wrapped(world).oauth?.company).toBe(COMPANY);
    for (const [tool, url] of usual()) expect(await attempt(url), `${tool} ${url}`).toBe('sent');
    expect(up.seen.every((request) => request.method === 'GET' && request.headers.authorization === `Bearer ${TOKEN}` && request.body === '')).toBe(true);
    // What was checked is what was sent, code for code.
    expect(up.seen.map((request) => request.url)).toEqual(usual('').map(([, url]) => url));
    expect(new URL(up.seen[1]?.url ?? '', up.origin).searchParams.get('query')).toBe("SELECT * FROM Customer WHERE Active IN (true, false) AND DisplayName LIKE '%Amy\\'s Bird + 100% & Söhne%' STARTPOSITION 51 MAXRESULTS 200");
    expect(world.audit).toEqual([]);
  });

  it('each belong to one tool: a bot without it is refused, whatever else it has', async () => {
    for (const [tool, url] of usual()) {
      current = settings({}, TOOLS.filter((name) => name !== `quickbooks__${tool}`));
      expect(await attempt(url), url).toBe('not a tool of this bot');
      current = settings({}, [`quickbooks__${tool}`]);
      expect(await attempt(url), url).toBe('sent');
    }
  });

  it('go to the books that were chosen and nowhere else: not the other ones, not the sign-in, not a look-alike', async () => {
    for (const books of ['test', 'real'] as const) {
      current = settings({ books });
      const of = makeBroker({ settings: () => current, quickbooksCompany: () => COMPANY });
      const mine = wrapped(of).oauth?.accessToken ?? '';
      const refused = async (origin: string): Promise<boolean> => {
        const answer = await ask(of.broker, { url: entryUrl(origin, ANOTHER, 'Customer', '1'), headers: { authorization: `Bearer ${mine}`, accept: 'application/json' } });
        expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' });
        // The right address passes the check of the origin and is refused for the company: nothing goes out in a test.
        return of.audit.at(-1)?.detail?.includes('another company') !== true;
      };
      expect(await refused(QUICKBOOKS_ORIGINS[books])).toBe(false);
      expect(await refused(QUICKBOOKS_ORIGINS[books === 'test' ? 'real' : 'test'])).toBe(true);
      for (const url of Object.values(QUICKBOOKS_SIGN_IN)) expect(await refused(new URL(url).origin)).toBe(true);
      for (const origin of ['http://quickbooks.api.intuit.com', 'https://quickbooks.api.intuit.com:8443', 'https://quickbooks.api.intuit.com.example.test', 'https://api.intuit.com', up.origin]) expect(await refused(origin), origin).toBe(true);
    }
  });
});

describe('the QuickBooks token: what is refused', () => {
  it('everything that is not a plain read, also where the address is a good one', async () => {
    const invoice = JSON.stringify({ CustomerRef: { value: '1' }, Line: [{ Amount: 100, DetailType: 'SalesItemLineDetail' }] });
    const base = `${up.origin}/v3/company/${COMPANY}`;
    for (const url of [`${base}/invoice?minorversion=75`, `${base}/invoice?operation=delete&minorversion=75`, `${base}/invoice/130/send?minorversion=75`, `${base}/batch?minorversion=75`, `${base}/query?minorversion=75`, ...usual().map(([, good]) => good)]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'REPORT'] as const) {
        expect(await attempt(url, { method, body: invoice }), `${method} ${url}`).not.toBe('sent');
      }
    }
    // A search can be sent as a POST too, and Intuit would only read. It is refused all the same: there is one way.
    expect(await attempt(`${base}/query?minorversion=75`, { method: 'POST', headers: { 'content-type': 'application/text' }, body: 'SELECT * FROM Customer' })).not.toBe('sent');
    expect(up.seen).toEqual([]);
    // The check itself, without the broker's own rule for reading in front of it.
    const good = usual()[0]?.[1] ?? '';
    const who = { connectorId: 'quickbooks', botId: 'assistant', settings: () => current, company: () => company };
    const headers = { authorization: `Bearer ${handle}`, accept: 'application/json' };
    expect(quickbooksRefusal({ url: good, method: 'GET', headers }, handle, who)).toBeNull();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) expect(quickbooksRefusal({ url: good, method, headers }, handle, who)).toBe('not a request that only reads');
    expect(quickbooksRefusal({ url: good, method: 'GET', headers, body: new Uint8Array() }, handle, who)).toBe('not a request that only reads');
    // Some servers take the real method from a header or a parameter.
    for (const name of ['x-http-method-override', 'x-http-method', 'x-method-override']) expect(await attempt(good, { headers: { [name]: 'POST' } })).toBe('a header the app does not send');
    expect(await attempt(`${good}&_method=POST`)).toBe('not one of the requests the app uses');
  });

  it('any header but the two the app sends, and those two with anything else in them', async () => {
    const good = usual()[0]?.[1] ?? '';
    const others: Record<string, string>[] = [{ 'content-type': 'application/json' }, { cookie: 'a=b' }, { 'x-forwarded-host': 'example.test' }, { host: 'example.test' }, { accept: '*/*' }, { authorization: `Bearer ${handle}, Bearer x` }, { authorization: `Basic ${handle}` }];
    for (const headers of others) expect(await attempt(good, { headers }), JSON.stringify(headers)).toBe('a header the app does not send');
  });

  it('another company than the one of the sign-in, whichever way it is written', async () => {
    for (const [, url] of usual(up.origin, ANOTHER)) expect(await attempt(url)).toBe('another company than the one signed in to');
    for (const other of [`${COMPANY}0`, COMPANY.slice(0, -1), `0${COMPANY}`]) expect(await attempt(entryUrl(up.origin, other, 'Customer', '1'))).toBe('another company than the one signed in to');
    const rest = 'customer/1?minorversion=75';
    for (const path of [`/v3/company/${COMPANY}/../${ANOTHER}/${rest}`, `/v3/company/${COMPANY}/%2e%2e/${ANOTHER}/${rest}`, `/v3/company//${ANOTHER}/${rest}`, `//v3/company/${COMPANY}/${rest}`, `/v3/company/${COMPANY}%2F..%2F${ANOTHER}/${rest}`, `/v3\\company\\${COMPANY}/${rest}`, `/v3/company/${COMPANY};realm=${ANOTHER}/${rest}`]) {
      expect(await attempt(`${up.origin}${path}`), path).not.toBe('sent');
    }
    expect(up.seen).toEqual([]);
  });

  it('everything else there is behind this address', async () => {
    const base = `${up.origin}/v3/company/${COMPANY}`;
    const version = 'minorversion=75';
    for (const rest of [
      `vendor/30?${version}`, `payment/5?${version}`, `employee/55?${version}`, `companyinfo/${COMPANY}?${version}`, `preferences?${version}`, `taxagency/1?${version}`, `attachable/1?${version}`, `download/1?${version}`, `cdc?entities=Customer&changedSince=2026-01-01&${version}`,
      `invoice/130/pdf?${version}`, `invoice/130?${version}&include=invoiceLink`, `invoice/130/?${version}`, 'invoice/130', `invoice/130?minorversion=74`, `invoice/130?${version}#x`, `invoice/130?${version}&`, `Invoice/130?${version}`, `invoice/abc?${version}`, `invoice/?${version}`,
      `reports/GeneralLedger?start_date=2026-01-01&end_date=2026-01-31&${version}`, `reports/TransactionList?start_date=2026-01-01&end_date=2026-01-31&summarize_column_by=Total&${version}`, `reports/ProfitAndLossDetail?start_date=2026-01-01&end_date=2026-01-31&summarize_column_by=Total&${version}`,
      `reports/ProfitAndLoss?${version}`, `reports/ProfitAndLoss?start_date=2026-01-01&end_date=2026-01-31&summarize_column_by=Customers&${version}`, `reports/ProfitAndLoss?end_date=2026-01-31&start_date=2026-01-01&summarize_column_by=Total&${version}`,
      `reports/ProfitAndLoss?start_date=2026-01-01&end_date=2026-13-01&summarize_column_by=Total&${version}`, `reports/AgedReceivables?report_date=2026-06-01&customer=1&${version}`, `reports/AgedReceivableDetail?report_date=2026-06-01&${version}`,
    ]) {
      expect(await attempt(`${base}/${rest}`), rest).toBe('not one of the requests the app uses');
    }
    for (const path of ['/', '/v3', '/v3/company', `/v3/company/${COMPANY}`, `/v3/company/${COMPANY}/`, '/v2/oauth2/tokens/revoke', '/v4/company/1/query', '/quickbooks/v4/customers']) expect(await attempt(`${up.origin}${path}`), path).toBe('not one of the requests the app uses');
    // The main process asks for the name of the company itself; no handle can.
    expect(await attempt(companyUrl(up.origin, COMPANY))).toBe('not one of the requests the app uses');
    const named = await ask(world.broker, { url: `http://user:pass@${new URL(up.origin).host}/v3/company/${COMPANY}/customer/1?${version}`, headers: { authorization: `Bearer ${handle}`, accept: 'application/json' } });
    expect(named.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(up.seen).toEqual([]);
  });

  it('any search the app does not make', async () => {
    const end = ' STARTPOSITION 1 MAXRESULTS 50';
    const paper = ` ORDERBY TxnDate DESC${end}`;
    for (const text of [
      `SELECT * FROM Vendor${end}`, `SELECT * FROM Employee${end}`, `SELECT * FROM CompanyInfo${end}`, `SELECT * FROM Payment${end}`, `SELECT * FROM Customers${end}`, `SELECT * FROM Customer, Employee${end}`, `SELECT COUNT(*) FROM Customer${end}`, `SELECT PrimaryTaxIdentifier FROM Customer${end}`, `select * from Customer${end}`,
      'SELECT * FROM Customer', 'SELECT * FROM Customer ', `SELECT * FROM Customer${end} `, ` SELECT * FROM Customer${end}`, `SELECT  * FROM Customer${end}`, `SELECT * FROM Customer;${end}`, 'SELECT * FROM Customer STARTPOSITION 0 MAXRESULTS 50', 'SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 0', 'SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 201', 'SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 1000', 'SELECT * FROM Customer STARTPOSITION 1000000 MAXRESULTS 50', 'SELECT * FROM Customer MAXRESULTS 50',
      `SELECT * FROM Customer${paper}`, `SELECT * FROM Invoice${end}`, `SELECT * FROM Invoice ORDERBY Balance DESC${end}`, `SELECT * FROM Customer WHERE${end}`, `SELECT * FROM Customer WHERE  AND Active IN (true, false)${end}`, `SELECT * FROM Customer AND Active IN (true, false)${end}`,
      `SELECT * FROM Customer WHERE Active IN (true, false) WHERE DisplayName LIKE '%a%'${end}`, `SELECT * FROM Customer WHERE DisplayName LIKE '%a%' AND Active IN (true, false)${end}`, `SELECT * FROM Customer WHERE Active IN (true, false) AND Active IN (true, false)${end}`, `SELECT * FROM Customer WHERE Active IN (true, false) AND ${end}`,
      `SELECT * FROM Customer WHERE DisplayName LIKE '%a%' OR 1 = 1${end}`, `SELECT * FROM Customer WHERE DisplayName LIKE '%a%' AND Notes LIKE '%b%'${end}`, `SELECT * FROM Customer WHERE Notes LIKE '%b%'${end}`, `SELECT * FROM Customer WHERE DisplayName LIKE '%%'${end}`, `SELECT * FROM Customer WHERE DisplayName LIKE '%a'${end}`, `SELECT * FROM Customer WHERE DisplayName = 'a'${end}`,
      `SELECT * FROM Account WHERE Classification = 'Anything'${end}`, `SELECT * FROM Account WHERE DisplayName LIKE '%a%'${end}`, `SELECT * FROM Bill WHERE VendorRef = '30'${paper}`, `SELECT * FROM Bill WHERE CustomerRef = '30'${paper}`, `SELECT * FROM Invoice WHERE CustomerRef = 'x'${paper}`, `SELECT * FROM Invoice WHERE CustomerRef = '1' OR CustomerRef = '2'${paper}`,
      `SELECT * FROM Invoice WHERE Balance > '1'${paper}`, `SELECT * FROM Invoice WHERE Balance >= '0'${paper}`, `SELECT * FROM Invoice WHERE TxnDate >= '2026-02-41'${paper}`, `SELECT * FROM Invoice WHERE TxnDate >= '2026-1-1'${paper}`, `SELECT * FROM Invoice WHERE TxnDate > '2026-01-01'${paper}`, `SELECT * FROM Invoice WHERE PrivateNote LIKE '%a%'${paper}`,
      `SELECT * FROM Customer WHERE DisplayName LIKE '%${'a'.repeat(BOOKS_MAX_TEXT + 1)}%'${end}`,
      `SELECT * FROM Customer${end}\nSELECT * FROM Employee${end}`,
    ]) {
      expect(await attempt(search(text)), text).toBe('not one of the searches the app makes');
    }
    expect(up.seen).toEqual([]);
  });

  it('a text that ends its own quotes, and a text written in codes that say something else', async () => {
    const end = ' STARTPOSITION 1 MAXRESULTS 50';
    for (const inner of ["a' OR Active = 'false", "a%' AND Notes LIKE '%b", "a\\", "a\\\\", "a\\\\' OR Active = 'false", "a\\n", "a'", "'", "a\u0000b", "a\nb", "a\u0085b"]) {
      expect(await attempt(search(`SELECT * FROM Customer WHERE DisplayName LIKE '%${inner}%'${end}`)), JSON.stringify(inner)).toBe('not one of the searches the app makes');
    }
    // What a bot asks for never gets that far: the app writes these so that they are text, or anything.
    for (const text of ["a' OR Active = 'false", 'a\\', "a\\' OR 1", 'a\nb', '\ud800x', "'", '%', '100%']) expect(await attempt(search(customersStatement({ ...PAGE, text }))), JSON.stringify(text)).toBe('sent');
    const good = search(customersStatement({ ...PAGE, text: 'Ab' }));
    for (const odd of [good.replace('Ab', '%41b'), good.replace('%20', '+'), good.replace('%27', '%2527'), good.replace('%2A', '%2a'), good.replace('%2A', '*'), good.replace('Ab', 'A%FFb'), good.replace('Ab', 'A%b'), good.replace('query=', 'QUERY='), good.replace('query?query=', 'query?query=x&query='), `${good}&query=${encodeStrict('SELECT * FROM Employee')}`]) {
      expect(odd === good, odd).toBe(false);
      expect(await attempt(odd), odd).not.toBe('sent');
    }
  });

  it('with the connection switched off, deleted, or the sign-in ended, at once', async () => {
    const good = usual()[0]?.[1] ?? '';
    expect(await attempt(good)).toBe('sent');
    company = null;
    expect(await attempt(good)).toBe('the sign-in has ended');
    company = ANOTHER;
    expect(await attempt(good)).toBe('another company than the one signed in to');
    company = COMPANY;
    current = settings({ enabled: false });
    expect(await attempt(good)).toBe('the connection is gone or switched off');
    current = Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant', tools: TOOLS }] });
    expect(await attempt(good)).toBe('the connection is gone or switched off');
    // Another kind under the same id is another connection.
    current = Settings.parse({ connectors: [{ kind: 'google-sheets', id: 'quickbooks', name: 'QuickBooks' }], bots: [{ id: 'assistant', name: 'Assistant', tools: TOOLS }] });
    expect(await attempt(good)).toBe('the connection is gone or switched off');
    current = settings();
    expect(await attempt(good)).toBe('sent');
  });

  it('the names of the tools are the ones the settings know', () => {
    const [connector] = settings().connectors;
    expect(connector === undefined ? [] : connectorToolNames(connector)).toEqual(TOOLS);
  });
});
