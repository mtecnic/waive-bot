/**
 * What the token of a Google Sheets connection may be used for, as the main
 * process enforces it. Every case goes through the real broker with a real
 * server behind it, so "refused" means that the request never left: the
 * agent host is played by a hand-written request that no bot tool would make.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sheetsRefusal } from '../../../src/main/broker/sheetsGuard';
import { isBrokerHandle } from '../../../src/shared/broker';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { appendUrl, changeUrl, encodeStrict, GOOGLE_SHEETS_ORIGIN, SPREADSHEET_FIELDS, spreadsheetUrl, valuesBody, valuesUrl } from '../../../src/shared/googleSheets';
import type { BrokerFetchRequest, SecretResolveRequest } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';
import { ask, makeBroker, startUpstream } from './helpers';
import type { Upstream, World } from './helpers';

const ORDERS = 'made-up-orders-sheet';
const STOCK = 'made-up-stock-sheet';
const OTHER = 'made-up-private-sheet';
const TOKEN = 'canary-sheets-token-41c7';
const TOOLS = ['list', 'read', 'find', 'add_rows', 'change_cells'].map((tool) => `sheets__${tool}`);

function settings(over: Record<string, unknown> = {}, tools: string[] = TOOLS): Settings {
  return Settings.parse({
    connectors: [{ kind: 'google-sheets', id: 'sheets', name: 'Google Sheets', allowChanges: true, spreadsheets: [{ id: ORDERS, name: 'Orders' }, { id: STOCK, name: 'Stock' }], ...over }],
    bots: [{ id: 'assistant', name: 'Assistant', tools }],
  });
}

let up: Upstream;
let world: World;
let current: Settings;
let handle: string;

beforeAll(async () => {
  up = await startUpstream();
});
afterAll(() => up.close());
beforeEach(() => {
  up.seen.length = 0;
  current = settings();
  world = makeBroker({ settings: () => current, hostOverrides: { googleSheetsApiBase: up.origin } });
  handle = wrapped().oauth?.accessToken ?? '';
});

function wrapped(): ConnectorCredential {
  const asked: SecretResolveRequest = { type: 'secret.resolve', requestId: 's', scope: 'connector', connectorId: 'sheets', botId: 'assistant', via: 'broker' } as SecretResolveRequest;
  return JSON.parse(world.broker.wrap(asked, JSON.stringify({ oauth: { accessToken: TOKEN, expiresAt: '2026-06-01T10:00:00Z' } }), current) ?? '{}') as ConnectorCredential;
}

type Method = BrokerFetchRequest['method'];
interface Attempt {
  method?: Method;
  headers?: Record<string, string>;
  body?: string;
}
const json = 'application/json';
/** The headers the app sends, for this method. */
const usual = (method: Method): Record<string, string> => ({ authorization: `Bearer ${handle}`, accept: json, ...(method === 'GET' ? {} : { 'content-type': json }) });

/** 'sent', or the reason the activity log gives for refusing it. */
async function attempt(url: string, { method = 'GET', headers = {}, body }: Attempt = {}): Promise<string> {
  const [seen, logged] = [up.seen.length, world.audit.length];
  const answer = await ask(world.broker, { url, method, headers: { ...usual(method), ...headers }, ...(body !== undefined ? { body: new TextEncoder().encode(body) } : {}) });
  if (up.seen.length > seen) return 'sent';
  expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' });
  // Every refusal is in the activity log, with the origin and never the address, the handle or the token.
  const row = world.audit.slice(logged);
  expect(row).toHaveLength(1);
  expect(row[0]).toMatchObject({ kind: 'broker', action: 'fetch', status: 'refused' });
  expect(row[0]?.resource).toMatch(/^https?:\/\/[^/]+$/);
  expect(JSON.stringify(row)).not.toContain(handle);
  expect(JSON.stringify(row)).not.toContain(TOKEN);
  return (row[0]?.detail ?? '').replace('refused destination; connector sheets for assistant: ', '');
}

const B2 = { tab: 'Stock', top: 2, bottom: 2, left: 2, right: 2 };
const HEAD = { tab: 'Stock', top: 1, bottom: 1, left: 1, right: 2 };
const PUT = (value: unknown = 5): Attempt => ({ method: 'PUT', body: valuesBody([[value as number]]) });
const POST = (rows: unknown[][] = [['Mug', 5]]): Attempt => ({ method: 'POST', body: valuesBody(rows as string[][]) });

describe('the Google Sheets token: the four requests there are', () => {
  it('go out with the token in them, and the host only ever held a handle', async () => {
    expect(isBrokerHandle(handle)).toBe(true);
    expect(JSON.stringify(wrapped())).not.toContain(TOKEN);
    expect(await attempt(spreadsheetUrl(up.origin, ORDERS))).toBe('sent');
    expect(await attempt(valuesUrl(up.origin, STOCK, [B2, HEAD], 'FORMULA'))).toBe('sent');
    expect(await attempt(valuesUrl(up.origin, STOCK, [{ ...B2, tab: "a/b's !x" }], 'FORMATTED_VALUE'))).toBe('sent');
    expect(await attempt(changeUrl(up.origin, ORDERS, B2), PUT())).toBe('sent');
    expect(await attempt(appendUrl(up.origin, ORDERS, HEAD), POST())).toBe('sent');
    expect(up.seen.every((request) => request.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    // What was checked is what was sent, code for code.
    expect(up.seen[2]?.url).toBe(valuesUrl('', STOCK, [{ ...B2, tab: "a/b's !x" }], 'FORMATTED_VALUE'));
    expect(up.seen[4]?.url).toBe(`/v4/spreadsheets/${ORDERS}/values/%27Stock%27%21A1%3AB1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`);
    expect(world.audit).toEqual([]);
  });

  it('go to Google Sheets and nowhere else', async () => {
    for (const origin of ['https://www.googleapis.com', 'https://gmail.googleapis.com', 'https://sheets.googleapis.com.example.test', 'http://sheets.googleapis.com', 'https://sheets.googleapis.com:8443', 'https://docs.google.com']) {
      const refused = await attempt(spreadsheetUrl(origin, ORDERS));
      expect(refused, origin).not.toBe('sent');
    }
    // The real address passes the check of the origin: only the network is missing here.
    const real = makeBroker({ settings: () => current, fetch: () => Promise.reject(new Error('no network')) });
    const minted = JSON.parse(real.broker.wrap({ type: 'secret.resolve', requestId: 's', scope: 'connector', connectorId: 'sheets', botId: 'assistant', via: 'broker' }, JSON.stringify({ oauth: { accessToken: TOKEN, expiresAt: '2026-06-01T10:00:00Z' } }), current) ?? '{}') as ConnectorCredential;
    const url = new URL(spreadsheetUrl(GOOGLE_SHEETS_ORIGIN, OTHER));
    const answer = await ask(real.broker, { url: url.href, headers: { authorization: `Bearer ${minted.oauth?.accessToken ?? ''}`, accept: json } });
    expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(real.audit[0]?.detail).toContain('a spreadsheet that is not on the list');
  });
});

describe('the Google Sheets token: which spreadsheets', () => {
  it('only the ones on the owner’s list, for every kind of request', async () => {
    const elsewhere = 'a spreadsheet that is not on the list';
    expect(await attempt(spreadsheetUrl(up.origin, OTHER))).toBe(elsewhere);
    expect(await attempt(valuesUrl(up.origin, OTHER, [B2], 'FORMATTED_VALUE'))).toBe(elsewhere);
    expect(await attempt(changeUrl(up.origin, OTHER, B2), PUT())).toBe(elsewhere);
    expect(await attempt(appendUrl(up.origin, OTHER, HEAD), POST())).toBe(elsewhere);
    expect(await attempt(spreadsheetUrl(up.origin, ORDERS.toUpperCase()))).toBe(elsewhere);
  });

  it('an id with more behind it, with codes, or left out is no known request', async () => {
    const fields = `?fields=${encodeStrict(SPREADSHEET_FIELDS)}`;
    for (const path of [
      `${ORDERS}/../${OTHER}${fields}`,
      `${ORDERS}/..%2F${OTHER}${fields}`,
      `${ORDERS}%2F..%2F${OTHER}${fields}`,
      `${ORDERS}/%2e%2e/${OTHER}${fields}`,
      `${ORDERS}//${OTHER}${fields}`,
      `${ORDERS}/${fields}`,
      `${ORDERS};x=1${fields}`,
      `%6dade-up-orders-sheet${fields}`,
      `${ORDERS}%20${fields}`,
      `${ORDERS}\\..\\${OTHER}${fields}`,
      `${ORDERS}@${OTHER}${fields}`,
      `${ORDERS}#/${OTHER}${fields}`,
      fields,
      '',
    ]) {
      expect(await attempt(`${up.origin}/v4/spreadsheets/${path}`), path).toMatch(/^not one of the requests|^a spreadsheet that is not on the list/);
    }
    for (const path of [`/v4/../v4/spreadsheets/${ORDERS}${fields}`, `/v4//spreadsheets/${ORDERS}${fields}`, `/V4/spreadsheets/${ORDERS}${fields}`, `/upload/v4/spreadsheets/${ORDERS}${fields}`, `/./v4/spreadsheets/${ORDERS}${fields}`, `/batch`, '/']) {
      expect(await attempt(`${up.origin}${path}`), path).toBe('not one of the requests the app uses');
    }
  });

  it('counts from the moment the owner changes it, for a handle that is already out', async () => {
    const url = spreadsheetUrl(up.origin, ORDERS);
    expect(await attempt(url)).toBe('sent');
    current = settings({ spreadsheets: [{ id: STOCK, name: 'Stock' }] });
    expect(await attempt(url)).toBe('a spreadsheet that is not on the list');
    current = settings({ enabled: false });
    expect(await attempt(url)).toBe('the connection is gone or switched off');
    current = Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant', tools: TOOLS }] });
    expect(await attempt(url)).toBe('the connection is gone or switched off');
    current = settings({}, ['read_file']);
    expect(await attempt(url)).toBe('not a tool of this bot');
    current = settings();
    expect(await attempt(url)).toBe('sent');
  });
});

describe('the Google Sheets token: which requests', () => {
  it('nothing else the interface offers: no batchUpdate, no clearing, no creating, no copying, no other reading', async () => {
    for (const [method, path] of [
      ['POST', `/v4/spreadsheets/${ORDERS}:batchUpdate`],
      ['POST', `/v4/spreadsheets/${ORDERS}:getByDataFilter`],
      ['POST', '/v4/spreadsheets'],
      ['POST', `/v4/spreadsheets/${ORDERS}/values:batchUpdate`],
      ['POST', `/v4/spreadsheets/${ORDERS}/values:batchClear`],
      ['POST', `/v4/spreadsheets/${ORDERS}/values:batchUpdateByDataFilter`],
      ['POST', `/v4/spreadsheets/${ORDERS}/values/%27Stock%27%21B2%3AB2:clear`],
      ['POST', `/v4/spreadsheets/${ORDERS}/sheets/0:copyTo`],
      ['GET', `/v4/spreadsheets/${ORDERS}/values/%27Stock%27%21B2%3AB2`],
      ['GET', `/v4/spreadsheets/${ORDERS}/developerMetadata/1`],
      ['DELETE', `/v4/spreadsheets/${ORDERS}`],
      ['DELETE', `/v4/spreadsheets/${ORDERS}/values/%27Stock%27%21B2%3AB2?valueInputOption=RAW`],
      ['PATCH', `/v4/spreadsheets/${ORDERS}/values/%27Stock%27%21B2%3AB2?valueInputOption=RAW`],
      ['HEAD', `/v4/spreadsheets/${ORDERS}`],
    ] as const) {
      const body = method === 'POST' || method === 'PATCH' ? { body: valuesBody([[5]]) } : {};
      expect(await attempt(`${up.origin}${path}`, { method, ...body }), `${method} ${path}`).not.toBe('sent');
    }
    expect(up.seen).toEqual([]);
  });

  it('a parameter more, less, twice, in another order or with another meaning is refused', async () => {
    const [titles, read, change, append] = [spreadsheetUrl(up.origin, ORDERS), valuesUrl(up.origin, ORDERS, [B2], 'FORMATTED_VALUE'), changeUrl(up.origin, ORDERS, B2), appendUrl(up.origin, ORDERS, HEAD)];
    for (const extra of ['&alt=media', '&access_token=x', '&key=x', '&fields=*', '&prettyPrint=false', '&callback=x', '&oauth_token=x', '&quotaUser=x', '&uploadType=media', '&upload_protocol=raw', '&$.xgafv=1', '&includeGridData=true', '&includeValuesInResponse=true', '&valueInputOption=USER_ENTERED', '&x-http-method-override=DELETE', '&', '#x']) {
      expect(await attempt(`${titles}${extra}`), extra).toBe('not one of the requests the app uses');
      expect(await attempt(`${read}${extra}`), extra).toBe('not one of the requests the app uses');
      expect(await attempt(`${change}${extra}`, PUT()), extra).toBe('not one of the requests the app uses');
      expect(await attempt(`${append}${extra}`, POST()), extra).toBe('not one of the requests the app uses');
    }
    for (const url of [titles.replace(/fields=.*/, 'fields=*'), titles.replace(/fields=.*/, 'fields=sheets.data'), titles.replace(/\?.*/, ''), read.replace('FORMATTED_VALUE', 'UNFORMATTED_VALUE'), read.replace('ROWS', 'COLUMNS'), read.replace('majorDimension=ROWS&', ''), read.replace(/&ranges=.*/, ''), read.replace('?', '?ranges=x&')]) {
      expect(await attempt(url), url).toBe('not one of the requests the app uses');
    }
    // USER_ENTERED is what would turn a bot's text into a formula.
    for (const url of [change.replace('RAW', 'USER_ENTERED'), change.replace(/\?.*/, ''), change.replace('RAW', 'raw'), change.replace('valueInputOption', 'valueinputoption')]) expect(await attempt(url, PUT()), url).toBe('not one of the requests the app uses');
    for (const url of [append.replace('RAW', 'USER_ENTERED'), append.replace('INSERT_ROWS', 'OVERWRITE'), append.replace(':append', ''), append.replace(':append', '%3Aappend'), append.replace(':append', ':clear')]) expect(await attempt(url, POST()), url).toBe('not one of the requests the app uses');
    expect(up.seen).toEqual([]);
  });

  it('a header more or a header that means something else is refused, whichever it is', async () => {
    const url = appendUrl(up.origin, ORDERS, HEAD);
    const odd: Record<string, string>[] = [{ 'x-http-method-override': 'DELETE' }, { 'X-HTTP-Method-Override': 'PUT' }, { 'x-http-method': 'DELETE' }, { 'x-method-override': 'DELETE' }, { 'x-goog-user-project': 'x' }, { 'x-goog-fieldmask': '*' }, { 'x-goog-api-key': 'x' }, { cookie: 'a=b' }, { 'content-type': 'multipart/mixed' }, { accept: '*/*' }, { host: 'example.test' }, { 'content-encoding': 'gzip' }];
    for (const headers of odd) {
      expect(await attempt(url, { ...POST(), headers }), JSON.stringify(headers)).toBe('a header the app does not send');
    }
    // The token in another place than its own header, or a second time.
    expect(await attempt(spreadsheetUrl(up.origin, ORDERS), { headers: { 'x-copy': handle } })).toBe('a header the app does not send');
    expect(await attempt(spreadsheetUrl(up.origin, ORDERS), { headers: { authorization: handle } })).toBe('a header the app does not send');
    expect(up.seen).toEqual([]);
  });

  it('a redirect is handed back and never followed, so the token goes nowhere else', async () => {
    const other = await startUpstream();
    up.on(`/v4/spreadsheets/${STOCK}`, (_request, response) => {
      response.writeHead(307, { location: `${other.origin}/collect` });
      response.end();
    });
    const answer = await ask(world.broker, { url: spreadsheetUrl(up.origin, STOCK), headers: usual('GET') });
    expect(answer.head).toMatchObject({ ok: true, status: 307 });
    expect(other.seen).toEqual([]);
    await other.close();
  });
});

describe('the Google Sheets token: tabs and ranges', () => {
  it('a range has to be written the one way the app writes it', async () => {
    const at = (coded: string): string => `${up.origin}/v4/spreadsheets/${ORDERS}/values/${coded}?valueInputOption=RAW`;
    for (const coded of ['Stock%21B2%3AB2', 'Stock!B2:B2', "'Stock'!B2:B2", '%27Stock%27%21B2', '%27Stock%27', 'Stock', '%27Stock%27%21B2%3aB2', '%2527Stock%2527%2521B2%253AB2', '%27Stock%27%21B%3AB', '%27Stock%27%212%3A2', '%27it%27s%27%21B2%3AB2', '%27Sto%63k%27%21B2%3AB2', '%27Stock%27%21B2%3AB2%2F..%2F..%2Fx', '%FF']) {
      expect(await attempt(at(coded), PUT()), coded).toBe('not one of the requests the app uses');
    }
    for (const coded of ['%27Stock%27%21B2%3AB2/..', '%27Stock%27%21B2%3AB2/../../x']) expect(await attempt(at(coded), PUT()), coded).toBe('not one of the requests the app uses');
  });

  it('a change never goes to a tab whose name holds a slash, a backslash or a code; reading it is a plain parameter', async () => {
    for (const tab of ['a/b', `../../${OTHER}/values/x`, 'a\\b', 'a%2Fb', '%2e%2e%2f']) {
      expect(await attempt(changeUrl(up.origin, ORDERS, { ...B2, tab }), PUT()), tab).toBe('a tab that cannot be named safely');
      expect(await attempt(appendUrl(up.origin, ORDERS, { ...HEAD, tab }), POST()), tab).toBe('a tab that cannot be named safely');
      expect(await attempt(valuesUrl(up.origin, ORDERS, [{ ...B2, tab }], 'FORMULA')), tab).toBe('sent');
    }
    for (const tab of ['a\nb', 'a\u0000b']) expect(await attempt(valuesUrl(up.origin, ORDERS, [B2, { ...B2, tab }], 'FORMULA')), JSON.stringify(tab)).toBe('a tab that cannot be named safely');
    // Signs that only look dangerous stay inside the name.
    for (const tab of ["it's", "x'!A1:Z9", 'a!b:c', 'a?b=c&d#e', '..']) expect(await attempt(changeUrl(up.origin, ORDERS, { ...B2, tab }), PUT()), tab).toBe('sent');
  });
});

describe('the Google Sheets token: changes', () => {
  it('go out only while the owner has switched changes on and the bot has that tool', async () => {
    current = settings({ allowChanges: false });
    expect(await attempt(changeUrl(up.origin, ORDERS, B2), PUT())).toBe('changes are not switched on');
    expect(await attempt(appendUrl(up.origin, ORDERS, HEAD), POST())).toBe('changes are not switched on');
    expect(await attempt(valuesUrl(up.origin, ORDERS, [B2], 'FORMULA'))).toBe('sent');
    current = settings({}, ['sheets__read', 'sheets__add_rows']);
    expect(await attempt(changeUrl(up.origin, ORDERS, B2), PUT())).toBe('not a tool of this bot');
    expect(await attempt(appendUrl(up.origin, ORDERS, HEAD), POST())).toBe('sent');
  });

  it('hold values and nothing else, for exactly the cells the address names', async () => {
    const url = changeUrl(up.origin, ORDERS, { ...B2, bottom: 3 });
    const bad = 'contents that do not fit the request';
    for (const body of [
      undefined,
      '',
      '{}',
      '[]',
      '{"majorDimension":"ROWS","values":[[5],[6]],"range":"\'Other\'!A1"}',
      '{"majorDimension":"COLUMNS","values":[[5],[6]]}',
      '{"values":[[5],[6]]}',
      '{"majorDimension":"ROWS","values":[[5],[6]],"values":[[7],[8]]}',
      '{ "majorDimension":"ROWS","values":[[5],[6]]}',
      '{"majorDimension":"ROWS","values":[[5],["\\u0061"]]}',
      valuesBody([[5]]),
      valuesBody([[5], [6], [7]]),
      valuesBody([[5, 1], [6, 1]]),
      valuesBody([[null], [null]]),
      valuesBody([['x'.repeat(2001)], [6]]),
      // Clearing a cell is not something this connection does.
      valuesBody([[''], [6]]),
      '{"majorDimension":"ROWS","values":[[{"userEnteredValue":{"formulaValue":"=A1"}}],[6]]}',
    ]) {
      expect(await attempt(url, { method: 'PUT', ...(body !== undefined ? { body } : {}) }), String(body).slice(0, 80)).toBe(bad);
    }
    expect(await attempt(url, { method: 'PUT', body: valuesBody([[5], [null]]) })).toBe('sent');
    // At most fifty cells, in at most five thousand.
    const wide = { ...B2, left: 1, right: 51 };
    expect(await attempt(changeUrl(up.origin, ORDERS, wide), { method: 'PUT', body: valuesBody([Array.from({ length: 51 }, () => 1)]) })).toBe(bad);
    const tall = { ...B2, top: 1, bottom: 5001 };
    expect(await attempt(changeUrl(up.origin, ORDERS, tall), { method: 'PUT', body: valuesBody(Array.from({ length: 5001 }, (_, i) => [i === 0 ? 1 : null])) })).toBe(bad);
    expect(await attempt(spreadsheetUrl(up.origin, ORDERS), { body: '{}' })).toBe(bad);
  });

  it('added rows go under row 1, one value or a blank per column, never an empty row, at most fifty', async () => {
    const url = appendUrl(up.origin, ORDERS, HEAD);
    const bad = 'contents that do not fit the request';
    for (const rows of [[['Mug']], [['Mug', 5, 6]], [[null, null]], [['Mug', '']], Array.from({ length: 51 }, () => ['Mug', 5]), []]) expect(await attempt(url, POST(rows)), JSON.stringify(rows).slice(0, 60)).toBe(bad);
    expect(await attempt(appendUrl(up.origin, ORDERS, { ...HEAD, top: 2, bottom: 2 }), POST())).toBe(bad);
    expect(await attempt(appendUrl(up.origin, ORDERS, { ...HEAD, bottom: 9 }), POST())).toBe(bad);
    expect(await attempt(url, POST([['Mug', null]]))).toBe('sent');
  });
});

describe('the Google Sheets token: where it cannot be', () => {
  it('the check decides alone, whoever calls it, and a connection of another kind has no way through it', () => {
    const request = { url: spreadsheetUrl(GOOGLE_SHEETS_ORIGIN, ORDERS), method: 'GET' as const, headers: { authorization: 'Bearer h', accept: json } };
    const who = (connectorId: string, botId: string, signedIn = true) => ({ connectorId, botId, settings: () => current, signedIn: () => signedIn });
    expect(sheetsRefusal(request, 'h', who('sheets', 'assistant'))).toBeNull();
    expect(sheetsRefusal(request, 'h', who('sheets', 'assistant', false))).toBe('the sign-in has ended');
    expect(sheetsRefusal(request, 'h', who('sheets', 'nobody'))).toBe('not a tool of this bot');
    expect(sheetsRefusal(request, 'h', who('shop', 'assistant'))).toBe('the connection is gone or switched off');
    expect(sheetsRefusal(request, 'other', who('sheets', 'assistant'))).toBe('a header the app does not send');
  });
});
