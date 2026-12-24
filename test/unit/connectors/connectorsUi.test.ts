/**
 * The "Your data" page: the decisions behind it (which bots may use a
 * connection, how the read or write mark may change, the allowed-address
 * warnings), the words of a connector approval, and the page itself
 * rendered to markup. Clicking through it in the running app is an e2e job.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SECRET_MASK } from '../../../src/agent-host/connectors/framing';
import { displayRequest, planRequest } from '../../../src/agent-host/connectors/http/request';
import { describeApproval } from '../../../src/renderer/src/features/approvals/describe';
import { describeConnectorCall } from '../../../src/renderer/src/features/connectors/approvalText';
import {
  accessMark,
  addressAdvice,
  botToolsFor,
  botsUsing,
  checkDraft,
  connectorIdFrom,
  hostEntryFrom,
  keepRaised,
  operationFromHand,
  removeConnector,
  saveConnector,
  secretInputFor,
  setRaised,
  testArgs,
  testFields,
  uniqueConnectorId,
} from '../../../src/renderer/src/features/connectors/model';
import { looksPrivate } from '../../../src/shared/homeAssistant';
import { HttpApiConnector } from '../../../src/shared/connectors';
import type { HttpOperation } from '../../../src/shared/connectors';
import { connectorsForBot, operationAccess } from '../../../src/shared/connectorTools';
import { Settings } from '../../../src/shared/settings';

const SHOP = HttpApiConnector.parse({
  kind: 'http-api',
  id: 'shop',
  name: 'Shop',
  baseUrl: 'https://api.shop.example.test/v1',
  allowedHosts: ['api.shop.example.test'],
  auth: { type: 'bearer' },
  operations: [
    { name: 'list_orders', description: 'List the orders', method: 'GET', path: '/orders', parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer' } }], access: 'read' },
    { name: 'get_order', description: 'One order', method: 'GET', path: '/orders/{id}', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], access: 'read' },
    { name: 'create_order', description: 'Place an order', method: 'POST', path: '/orders', bodySchema: { type: 'object' }, access: 'write' },
  ],
});
const BOOKS = { kind: 'database', id: 'books', name: 'Books', engine: 'sqlite', file: '/data/books.sqlite' };

function settings(over: Record<string, unknown> = {}): Settings {
  return Settings.parse({
    bots: [
      { id: 'clerk', name: 'Clerk', tools: ['read_file', 'shop__list_orders', 'shop__get_order', 'shop__create_order', 'shop__gone_action'] },
      { id: 'reader', name: 'Reader', tools: ['read_file', 'web_fetch'] },
    ],
    connectors: [SHOP, BOOKS],
    ...over,
  });
}

const toolsOf = (from: Settings, botId: string): string[] => from.bots.find((bot) => bot.id === botId)?.tools ?? [];

describe('C1, X-18: "Bots that may use this" is the bot\'s own tool list and nothing else', () => {
  it('a tick adds every tool of the connection to that bot; no tick removes them all; other tools are untouched', () => {
    const base = settings();
    expect(botsUsing(base, SHOP)).toEqual(['clerk']);
    const next = saveConnector(base, SHOP, ['reader']);
    expect(next.bots.find((bot) => bot.id === 'reader')?.tools).toEqual(['read_file', 'web_fetch', 'shop__list_orders', 'shop__get_order', 'shop__create_order']);
    expect(next.bots.find((bot) => bot.id === 'clerk')?.tools).toEqual(['read_file']);
    // What the host offers follows from that list alone.
    expect(connectorsForBot(next.connectors, toolsOf(next, 'reader')).map((connector) => connector.id)).toEqual(['shop']);
    expect(connectorsForBot(next.connectors, toolsOf(next, 'clerk'))).toEqual([]);
    expect(Settings.safeParse(next).success).toBe(true);
  });

  it('saving again drops names of actions the connection no longer has, and leaves an unchanged bot object alone', () => {
    const base = settings();
    const next = saveConnector(base, SHOP, ['clerk']);
    expect(toolsOf(next, 'clerk')).toEqual(['read_file', 'shop__list_orders', 'shop__get_order', 'shop__create_order']);
    expect(next.bots.find((bot) => bot.id === 'reader')).toBe(base.bots.find((bot) => bot.id === 'reader'));
    expect(botToolsFor({ tools: ['a', 'shop__x', 'books__query'] }, SHOP, false)).toEqual(['a', 'books__query']);
  });

  it('a new connection is added; a deleted one takes its tool names off every bot, so a later one with the same id inherits nothing', () => {
    const added = saveConnector(settings({ connectors: [] }), SHOP, []);
    expect(added.connectors.map((connector) => connector.id)).toEqual(['shop']);
    const removed = removeConnector(settings(), 'shop');
    expect(removed.connectors.map((connector) => connector.id)).toEqual(['books']);
    expect(toolsOf(removed, 'clerk')).toEqual(['read_file']);
    expect(toolsOf(removed, 'reader')).toEqual(['read_file', 'web_fetch']);
  });

  it('ids start with a letter, fit 24 characters and do not collide', () => {
    expect(connectorIdFrom('Our Shop!')).toBe('our-shop');
    expect(connectorIdFrom('2024 orders')).toBe('api-2024-orders');
    expect(connectorIdFrom('')).toBe('api');
    expect(uniqueConnectorId(['shop', 'shop-2'], 'Shop')).toBe('shop-3');
    expect(uniqueConnectorId([], 'x'.repeat(60)).length).toBeLessThanOrEqual(24);
  });
});

describe('C2: the read or write mark can be raised, never lowered', () => {
  const read: HttpOperation = SHOP.operations[0] as HttpOperation;
  const write: HttpOperation = SHOP.operations[2] as HttpOperation;

  it('a write by its method is fixed; a read can be raised; a raise that was saved stays', () => {
    expect(accessMark(write)).toMatchObject({ access: 'write', canChange: false });
    expect(accessMark(read)).toMatchObject({ access: 'read', canChange: true });
    const raised = setRaised(read, true);
    expect(operationAccess(raised)).toBe('write');
    // Ticked in this sitting, not saved yet: it can still be taken back.
    expect(accessMark(raised, read)).toMatchObject({ access: 'write', canChange: true });
    expect(operationAccess(setRaised(raised, false, read))).toBe('read');
    // Saved as raised: the box is locked and unticking does nothing.
    expect(accessMark(raised, raised)).toMatchObject({ access: 'write', canChange: false });
    expect(setRaised(raised, false, raised)).toBe(raised);
    expect(setRaised(write, false)).toBe(write);
    expect(setRaised(write, true)).toBe(write);
  });

  it('importing the description again, or editing, cannot turn an action that asks into one that does not', () => {
    const savedRaised = [{ ...read, accessRaised: true }, write];
    const fresh = [read, { ...write, method: 'GET' as const, access: 'read' as const }];
    const kept = keepRaised(fresh, savedRaised);
    expect(kept.map((operation) => operationAccess(operation))).toEqual(['write', 'write']);
    const checked = checkDraft({ ...SHOP, operations: fresh }, { ...SHOP, operations: savedRaised });
    expect(checked.ok && checked.connector.operations.map((operation) => operationAccess(operation))).toEqual(['write', 'write']);
  });

  it('an action added by hand: GET and HEAD read, every other method is a write; placeholders become values', () => {
    const got = operationFromHand({ method: 'GET', path: '/orders/{id}', description: 'One order', parameters: [{ name: 'expand', in: 'query', kind: 'yes-no', required: false }] }, ['get_orders_id']);
    expect(got).toEqual({
      ok: true,
      operation: {
        name: 'get_orders_id_2',
        description: 'One order',
        method: 'GET',
        path: '/orders/{id}',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'expand', in: 'query', required: false, schema: { type: 'boolean' } }],
        bodyEncoding: 'json',
        access: 'read',
      },
    });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const built = operationFromHand({ method, path: '/orders', description: '', parameters: [] }, []);
      expect(built.ok && built.operation.access, method).toBe('write');
    }
    expect(operationFromHand({ method: 'GET', path: 'orders', description: '', parameters: [] }, []).ok).toBe(false);
    expect(operationFromHand({ method: 'GET', path: '/orders?x=1', description: '', parameters: [] }, []).ok).toBe(false);
    expect(operationFromHand({ method: 'GET', path: '/orders', description: '', parameters: [{ name: 'item', in: 'body', kind: 'text', required: true }] }, []).ok).toBe(false);
    expect(operationFromHand({ method: 'GET', path: '/orders', description: '', parameters: [{ name: 'id', in: 'path', kind: 'text', required: true }] }, []).ok).toBe(false);
  });
});

describe('X-06, C2: the allowed-addresses list and its warnings', () => {
  it('an entry is a host, or a host and a port, taken from whatever was typed; nothing wider is accepted', () => {
    expect(hostEntryFrom(' Files.Example.com ')).toEqual({ ok: true, entry: 'files.example.com' });
    expect(hostEntryFrom('192.168.1.20:8080')).toEqual({ ok: true, entry: '192.168.1.20:8080' });
    expect(hostEntryFrom('https://api.example.com:8443/v1/orders?x=1')).toEqual({ ok: true, entry: 'api.example.com:8443' });
    expect(hostEntryFrom('http://localhost/')).toEqual({ ok: true, entry: 'localhost' });
    for (const bad of ['', '*.example.com', 'ftp://example.com', 'exa mple.com', 'example.com:99999', 'example.com/path/x', 'user@example.com', '[::1]:80']) {
      expect(hostEntryFrom(bad).ok, bad).toBe(false);
    }
  });

  it('knows an address on the owner\'s own computer or network when it sees one', () => {
    for (const host of ['localhost', '127.0.0.1:8080', '10.0.0.5', '172.16.4.4', '172.31.0.1', '192.168.1.20:5000', '100.64.0.1', 'nas.local', 'erp.internal:8080', 'printer', 'router.lan']) expect(looksPrivate(host), host).toBe(true);
    for (const host of ['api.example.com', '8.8.8.8', '172.32.0.1', '192.169.1.1', 'example.com:8443']) expect(looksPrivate(host), host).toBe(false);
    // An IPv6 address as it stands in a URL, and two places in a private range where a rented server keeps its secrets.
    for (const host of ['[::1]:8123', '[fd12:3456::9]', '[fc00::1]:80']) expect(looksPrivate(host), host).toBe(true);
    for (const host of ['[2606:4700::1]', '[fe80::1]:8123', '[fd00:ec2::254]', '[fd20:ce::254]:80', '100.100.100.200', '100.100.100.200:80']) expect(looksPrivate(host), host).toBe(false);
  });

  it('http to the internet is a problem; http on the owner\'s network needs a line on the list and then warns that sign-in details travel unencrypted', () => {
    const at = (baseUrl: string, allowedHosts: string[], auth: HttpApiConnector['auth'] = { type: 'bearer' }) => addressAdvice({ baseUrl, allowedHosts, auth });
    expect(at('https://api.example.com', [])).toEqual({ problems: [], warnings: [] });
    expect(at('http://api.example.com', []).problems[0]).toContain('has to be reached with https://');
    const unlisted = at('http://192.168.1.20:8080/api', []);
    expect(unlisted.problems[0]).toContain('once it is on the allowed list');
    expect(unlisted.suggestEntry).toBe('192.168.1.20:8080');
    const listed = at('http://192.168.1.20:8080/api', ['192.168.1.20:8080']);
    expect(listed.problems).toEqual([]);
    expect(listed.warnings[0]).toContain('The sign-in details and everything a bot sends or reads travel across your network');
    expect(listed.warnings[1]).toContain('192.168.1.20:8080 is on your own computer or network');
    // Listed without its port is not this address.
    expect(at('http://192.168.1.20:8080/api', ['192.168.1.20']).problems).toHaveLength(1);
    expect(at('http://192.168.1.20:8080', ['192.168.1.20:8080'], { type: 'none' }).warnings[0]).not.toContain('sign-in details');
    // Putting an internet address on the list does not make http to it acceptable.
    expect(at('http://api.example.com', ['api.example.com']).problems[0]).toContain('has to be reached with https://');
    expect(at('https://nas.local', []).suggestEntry).toBe('nas.local');
    expect(at('https://user:pw@api.example.com', []).problems[0]).toContain('Take the user name and password out');
    expect(at('not an address', []).problems).toHaveLength(1);
    expect(at('https://address-needed.invalid', []).problems[0]).toContain('Enter its address');
  });

  it('the page\'s warning and the host\'s rule agree: what the page calls a problem, the host refuses', () => {
    const cases: [string, string[]][] = [
      ['http://192.168.1.20:8080/api', []],
      ['http://192.168.1.20:8080/api', ['192.168.1.20']],
      ['http://192.168.1.20:8080/api', ['192.168.1.20:8080']],
      ['http://api.example.com', []],
      ['https://api.example.com', []],
    ];
    // (http to a listed internet name passes the host's first check and is refused when the name resolves to a public
    // address: test/unit/connectors/httpConnector.test.ts. The page calls it a problem from the way it is written.)
    for (const [baseUrl, allowedHosts] of cases) {
      const connector = { ...SHOP, baseUrl, allowedHosts };
      const plan = planRequest(connector, SHOP.operations[0] as HttpOperation, {});
      const pageProblem = addressAdvice(connector).problems.length > 0;
      expect(!plan.ok, `${baseUrl} [${allowedHosts.join()}]`).toBe(pageProblem);
    }
  });

  it('a draft is checked before saving, and refused in plain words', () => {
    expect(checkDraft(SHOP).ok).toBe(true);
    expect(checkDraft({ ...SHOP, name: '  ' })).toEqual({ ok: false, message: 'Give the connection a name.' });
    expect(checkDraft({ ...SHOP, baseUrl: 'https://' })).toMatchObject({ ok: false });
    expect(checkDraft({ ...SHOP, baseUrl: 'http://api.shop.example.test' })).toMatchObject({ ok: false });
    expect(checkDraft({ ...SHOP, operations: [SHOP.operations[0] as HttpOperation, SHOP.operations[0] as HttpOperation] })).toEqual({ ok: false, message: 'Two actions have the same name. Rename or remove one of them.' });
    expect(checkDraft({ ...SHOP, auth: { type: 'oauth2', authorizationUrl: 'https://s.example.test/a', tokenUrl: 'https://s.example.test/t', clientId: 'enter-your-client-id', scopes: [], clientAuth: 'none' } })).toMatchObject({ ok: false });
  });
});

describe('SEC4: sign-in details are typed in and never read back', () => {
  it('what is stored comes from the boxes for the chosen kind of sign-in, and only when they are filled', () => {
    const typed = { key: 'k-123456', username: 'u', password: 'p-123456' };
    expect(secretInputFor({ type: 'api-key', in: 'header', name: 'X-Api-Key' }, typed)).toEqual({ apiKey: 'k-123456' });
    expect(secretInputFor({ type: 'bearer' }, typed)).toEqual({ bearer: 'k-123456' });
    expect(secretInputFor({ type: 'basic' }, typed)).toEqual({ basic: { username: 'u', password: 'p-123456' } });
    expect(secretInputFor({ type: 'basic' }, { ...typed, password: '' })).toBeNull();
    expect(secretInputFor({ type: 'bearer' }, { ...typed, key: '' })).toBeNull();
    expect(secretInputFor({ type: 'none' }, typed)).toBeNull();
    expect(secretInputFor({ type: 'oauth2', authorizationUrl: 'https://a.example.test', tokenUrl: 'https://t.example.test', clientId: 'c', scopes: [], clientAuth: 'none' }, typed)).toBeNull();
  });

  it('the page API for connector secrets has no call that returns a value', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const ipc = readFileSync(join(__dirname, '..', '..', '..', 'src', 'shared', 'ipc.ts'), 'utf8');
    const block = /connectors: \{([\s\S]*?)\n {2}\};/.exec(ipc)?.[1] ?? '';
    expect(block).toContain('setSecret(');
    expect(block).toMatch(/setSecret\([^)]*\): Promise<void>/);
    expect(block).toMatch(/hasSecret\([^)]*\): Promise<boolean>/);
    expect(block).toMatch(/removeSecret\([^)]*\): Promise<void>/);
    expect(block).not.toMatch(/getSecret|readSecret|revealSecret/);
  });
});

describe('the test-call form', () => {
  it('one box per value, with the content box for an action that sends one', () => {
    expect(testFields(SHOP.operations[0] as HttpOperation)).toEqual([{ name: 'limit', label: 'limit (after the "?")', required: false, kind: 'number' }]);
    expect(testFields(SHOP.operations[1] as HttpOperation)).toEqual([{ name: 'id', label: 'id (in the address)', required: true, kind: 'text' }]);
    expect(testFields(SHOP.operations[2] as HttpOperation).map((field) => [field.name, field.kind])).toEqual([['body', 'json']]);
    expect(testFields({ path: '/a/{x}', parameters: [] }).map((field) => field.name)).toEqual(['x']);
  });

  it('typed text becomes values; an empty optional box is not sent; a bad one is named', () => {
    const fields = [...testFields(SHOP.operations[0] as HttpOperation), ...testFields(SHOP.operations[2] as HttpOperation), { name: 'flag', label: 'flag', required: false, kind: 'yes-no' as const }];
    expect(testArgs(fields, { limit: ' 5 ', body: '{"item":"Chair","quantity":1}', flag: 'Yes' })).toEqual({ ok: true, args: { limit: 5, body: { item: 'Chair', quantity: 1 }, flag: true } });
    expect(testArgs(fields, {})).toEqual({ ok: true, args: {} });
    expect(testArgs(fields, { limit: 'many' })).toMatchObject({ ok: false });
    expect(testArgs(fields, { body: '{not json' })).toMatchObject({ ok: false });
    expect(testArgs(fields, { flag: 'maybe' })).toMatchObject({ ok: false });
    expect(testArgs(testFields(SHOP.operations[1] as HttpOperation), {})).toEqual({ ok: false, message: 'Enter a value for "id".' });
  });
});

describe('C2: the words of a connector approval', () => {
  const plan = planRequest(SHOP, SHOP.operations[2] as HttpOperation, { body: { item: 'Chair', quantity: 2 } });
  if (!plan.ok) throw new Error('fixture');
  const shown = displayRequest(SHOP, plan.request);
  const payload = { connectorId: 'shop', tool: 'shop__create_order', method: shown.method, url: shown.url, headers: shown.headers, body: shown.body };

  it('shows the method, the whole address, every header with the sign-in masked, and the whole body', () => {
    const described = describeConnectorCall(payload);
    expect(described?.title).toBe('Send new information to api.shop.example.test');
    expect(described?.lines).toEqual([
      { label: 'Connection', value: 'shop' },
      { label: 'Action', value: 'shop__create_order' },
      { label: 'Method', value: 'POST' },
      { label: 'Address', value: 'https://api.shop.example.test/v1/orders' },
      { label: 'Header accept', value: 'application/json, */*;q=0.5' },
      { label: 'Header authorization', value: `Bearer ${SECRET_MASK}` },
      { label: 'Header content-type', value: 'application/json' },
      { label: 'Header user-agent', value: 'waivebot/1 (connector)' },
    ]);
    expect(described?.body).toBe('{\n  "item": "Chair",\n  "quantity": 2\n}');
    // The inbox reaches it through the table of describers.
    expect(describeApproval({ kind: 'connector-call', payload })).toEqual(described);
  });

  it('a call without content says so; a key in the address is shown masked in the address', () => {
    const keyed = { ...SHOP, auth: { type: 'api-key' as const, in: 'query' as const, name: 'api_key' } };
    const remove = planRequest(keyed, { name: 'delete_order', description: '', method: 'DELETE', path: '/orders/{id}', parameters: [], bodyEncoding: 'json', access: 'write' }, { id: 7 });
    if (!remove.ok) throw new Error('fixture');
    const display = displayRequest(keyed, remove.request);
    const described = describeConnectorCall({ connectorId: 'shop', tool: 'shop__delete_order', method: display.method, url: display.url, headers: display.headers });
    expect(described?.title).toBe('Delete something from api.shop.example.test');
    expect(described?.lines).toContainEqual({ label: 'Address', value: `https://api.shop.example.test/v1/orders/7?api_key=${SECRET_MASK}` });
    expect(described?.lines.at(-1)).toEqual({ label: 'Content sent', value: 'None' });
    expect(described?.body).toBeUndefined();
  });

  it('a payload that is not a connector call is not described, so the inbox lists it field by field', () => {
    for (const other of [null, 'x', [], { anything: 'x' }, { ...payload, headers: 'none' }, { ...payload, headers: { a: 1 } }, { ...payload, url: 5 }]) expect(describeConnectorCall(other)).toBeNull();
  });
});

/**
 * The page's components are JSX files, which the type check of the tests
 * does not read; they are loaded by path at run time and given the shape of
 * the props this file passes.
 */
const FEATURE = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features', 'connectors');
type Props = Record<string, unknown>;
async function component(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURE, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}

describe('the "Your data" page, rendered', async () => {
  const ConnectorsPage = await component('ConnectorsView.tsx', 'ConnectorsPage');
  const HttpConnectorEditor = await component('HttpConnectorEditor.tsx', 'HttpConnectorEditor');
  const TestCallPanel = await component('TestCallPanel.tsx', 'TestCallPanel');
  const page = { settings: settings(), saveSettings: () => Promise.resolve(true) };
  const editor = { ...page, onSaved: () => undefined, onClose: () => undefined };

  it('lists connections of both kinds and offers to add one', () => {
    const html = renderToStaticMarkup(createElement(ConnectorsPage, page));
    expect(html).toContain('data-testid="connectors-view"');
    expect(html).toContain('data-testid="connector-add"');
    expect(html.match(/data-testid="connector-row"/g)).toHaveLength(2);
    expect(html).toContain('Web service, 3 actions; used by 1 bot');
    expect(html).toContain('Database (SQLite file); no bot uses it yet');
    expect(renderToStaticMarkup(createElement(ConnectorsPage, { ...page, settings: settings({ connectors: [] }) }))).toContain('Nothing is connected yet.');
  });

  it('a new web service starts with import from a file, pasted text, or by hand', () => {
    const html = renderToStaticMarkup(createElement(HttpConnectorEditor, editor));
    for (const id of ['connector-import-file', 'connector-import-text', 'connector-import-submit', 'connector-by-hand']) expect(html, id).toContain(`data-testid="${id}"`);
  });

  it('the form of a saved web service has every part the owner needs, and no stored secret in it', () => {
    const html = renderToStaticMarkup(createElement(HttpConnectorEditor, { ...editor, saved: SHOP }));
    for (const id of [
      'connector-op-list_orders',
      'connector-op-access-list_orders',
      'connector-op-create_order',
      'connector-op-access-create_order',
      'connector-host-add',
      'connector-secret',
      'connector-bot-clerk',
      'connector-bot-reader',
      'connector-test-list_orders',
      'connector-test-create_order',
      'connector-save',
      'connector-delete',
      'connector-import-text',
      'connector-import-submit',
    ]) {
      expect(html, id).toContain(`data-testid="${id}"`);
    }
    // The write is marked and its box cannot be unticked; the read's box is free.
    expect(html).toMatch(/data-testid="connector-op-create_order" data-access="write"/);
    expect(html).toMatch(/<input[^>]*data-testid="connector-op-access-create_order"[^>]*disabled/);
    expect(html).not.toMatch(/<input[^>]*data-testid="connector-op-access-list_orders"[^>]*disabled/);
    // The secret box is a password box with nothing in it; the ticked bot is ticked.
    expect(html).toMatch(/<input[^>]*type="password"[^>]*data-testid="connector-secret"[^>]*value=""/);
    expect(html).toMatch(/<input[^>]*data-testid="connector-bot-clerk"[^>]*checked/);
    expect(html).not.toMatch(/<input[^>]*data-testid="connector-bot-reader"[^>]*checked/);
  });

  it('a connection on the owner\'s network over http shows the warning about unencrypted sign-in details', () => {
    const local = { ...SHOP, baseUrl: 'http://192.168.1.20:8080/api', allowedHosts: ['192.168.1.20:8080'] };
    const html = renderToStaticMarkup(createElement(HttpConnectorEditor, { ...editor, saved: local }));
    expect(html).toContain('data-testid="connector-host-warning"');
    expect(html).toContain('This connection is not encrypted (http). The sign-in details and everything a bot sends or reads travel across your network');
    const unlisted = renderToStaticMarkup(createElement(HttpConnectorEditor, { ...editor, saved: { ...local, allowedHosts: [] } }));
    expect(unlisted).toContain('data-testid="connector-address-problem"');
    expect(unlisted).toContain('data-testid="connector-host-suggest"');
  });

  it('the test panel shows the boxes of the action and a button that says what it does', () => {
    const bots = [{ id: 'clerk', name: 'Clerk' }];
    const read = renderToStaticMarkup(createElement(TestCallPanel, { connector: SHOP, operation: SHOP.operations[1] as HttpOperation, bots, onClose: () => undefined }));
    expect(read).toContain('data-testid="connector-test-arg-id"');
    expect(read).toContain('Run the test');
    const write = renderToStaticMarkup(createElement(TestCallPanel, { connector: SHOP, operation: SHOP.operations[2] as HttpOperation, bots, onClose: () => undefined }));
    expect(write).toContain('Show what would be sent');
    // The confirm button exists only after the exact request has come back and been shown.
    expect(write).not.toContain('connector-test-confirm');
  });
});
