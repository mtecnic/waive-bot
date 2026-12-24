import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readGraphql } from '../../../src/agent-host/connectors/http/graphql';
import { displayRequest, planRequest } from '../../../src/agent-host/connectors/http/request';
import { DEFAULT_CONTROL_TIMEOUT_MS } from '../../../src/agent-host/mainLink';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { REQUEST_TIMEOUT_MS, requestToken, TOKEN_REFUSED, tokenAddress } from '../../../src/main/oauth/clientCredentials';
import { createGuardedFetch } from '../../../src/main/oauth/guardedFetch';
import { connectorBinding } from '../../../src/main/secretBinding';
import { Vault } from '../../../src/main/vault';
import type { AuditInput } from '../../../src/shared/audit';
import { HttpApiConnector, HttpOperation } from '../../../src/shared/connectors';
import { connectorToolNames, graphqlReads, operationAccess } from '../../../src/shared/connectorTools';
import { Settings } from '../../../src/shared/settings';
import { keyProblem, missingScopes, presetConnector, presetOperations, shopAddress, shopAddressShown, shopPreset } from '../../../src/shared/shopPresets';
import type { MockShop } from '../../fixtures/mockShop';
import { startMockShop } from '../../fixtures/mockShop';
import { FakeCipher } from '../oauth/helpers';
import { approveOnce, createRig, denyByUser } from './helpers';
import type { Decide, Rig } from './helpers';

const shopify = shopPreset('shopify');
const CLIENT = { id: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6', secret: ['shpss', 'made0up0for0the0test'].join('_') };
const operation = (name: string): HttpOperation => shopify.operations.find((entry) => entry.name === name)!;

let shop: MockShop;
let dir: string;
let secrets: ConnectorSecrets;
let settings: Settings;
let audit: AuditInput[];
let now: number;
/** When set, the token address is this and not the stand-in. */
let tokenFetch: typeof fetch | undefined;

const never = (): Promise<Response> => Promise.reject(new Error('not to be used here'));

function setUp(changes: boolean, over: Partial<HttpApiConnector> = {}): HttpApiConnector {
  const made = presetConnector(shopify, { id: 'shopify', name: 'Shopify', baseUrl: `${shop.origin}/admin/api/2026-10`, changes });
  const connector = HttpApiConnector.parse({ ...made, allowedHosts: [new URL(shop.origin).host], ...over });
  settings = Settings.parse({ connectors: [connector], bots: [{ id: 'assistant', name: 'Assistant', tools: connectorToolNames(connector) }] });
  return connector;
}

beforeEach(async () => {
  shop = await startMockShop({ client: CLIENT });
  dir = await mkdtemp(join(tmpdir(), 'waivebot-shopify-'));
  audit = [];
  now = Date.parse('2026-12-24T08:00:00.000Z');
  tokenFetch = undefined;
  setUp(true);
  const listedFetch = createGuardedFetch({ allowLoopback: false, ownNetwork: true });
  secrets = new ConnectorSecrets(new Vault(dir, new FakeCipher()), {
    settings: () => settings,
    audit: { append: (entry) => (audit.push(entry), Promise.resolve()) },
    // The stand-in is an address on this computer that the connection lists by name, so the way for strangers' addresses is not taken.
    tokens: { listedFetch: (input, init) => (tokenFetch ?? listedFetch)(input, init), guardedFetch: never },
    now: () => new Date(now),
  });
});
afterEach(async () => {
  await shop.close();
  await rm(dir, { recursive: true, force: true });
});

const enter = (key: { id: string; secret: string } = CLIENT): Promise<void> => secrets.set('shopify', 'assistant', { basic: { username: key.id, password: key.secret } }, settings);

/** The real tools and the real store of keys, with the owner's answer to every question given beforehand. */
function rig(decide: Decide = denyByUser): Rig {
  const made = createRig({ settings: { connectors: settings.connectors, bots: settings.bots }, decide });
  made.deps.credential = async (connectorId, botId) => {
    const released = await secrets.resolve(connectorId, botId, settings);
    return released.reason === 'not-answering' ? 'not-answering' : released.value;
  };
  return made;
}

const asked = (): { path: string; body: string }[] => shop.requests.filter((request) => request.path.endsWith('/graphql.json'));

describe('GraphQL: what only reads', () => {
  it('is one query and nothing else; whatever is not plainly that counts as a change', () => {
    for (const reads of ['query A { shop { name } }', 'query A($id: ID!) { order(id: $id) { ...F } } fragment F on Order { id }', 'query A { orders(query: "mutation { x }") { id } } # mutation B { y }']) expect(graphqlReads(reads), reads).toBe(true);
    for (const changes of [
      'mutation A { x }',
      'query A { x } mutation B { y }',
      'mutation B { y } query A { x }',
      'query A { x } query B { y }',
      'subscription A { x }',
      '{ shop { name } }',
      'query A { x } # a remark\rmutation B { y }',
      'query A { x(a: """ " """) } mutation B { y }',
      'query A { x',
      'query A { x(] }',
      'query A { x } { y }',
      'fragment F on X { y } { z }',
      'fragment F on X { y } mutation B { y }',
      '',
    ])
      expect(graphqlReads(changes), changes).toBe(false);
  });

  it('the stored word "read" lowers nothing, and an owner\'s "ask first" stays', () => {
    const order = operation('list_orders');
    expect(operationAccess(order)).toBe('read');
    expect(operationAccess({ ...order, accessRaised: true })).toBe('write');
    expect(operationAccess({ ...operation('set_price'), access: 'read' })).toBe('write');
    const { graphql: _question, ...plainPost } = order;
    expect(operationAccess(plainPost)).toBe('write');
    expect(operationAccess({ ...order, method: 'DELETE' })).toBe('write');
  });

  it('no action may carry a second question beside its own', () => {
    const order = operation('list_orders');
    const refused: Partial<HttpOperation>[] = [
      { method: 'GET' },
      { bodySchema: { type: 'object' } },
      { bodyEncoding: 'form' },
      { path: '/{query}' },
      { parameters: [{ name: 'query', in: 'query', required: false, schema: {} }] },
      { fixed: [{ in: 'query', name: 'query', value: 'mutation { x }' }] },
    ];
    expect(HttpOperation.safeParse(order).success).toBe(true);
    for (const over of refused) expect(HttpOperation.safeParse({ ...order, ...over }).success, JSON.stringify(over)).toBe(false);
  });

  it('a bot fills in values and never the question', () => {
    const plan = planRequest(setUp(false), operation('list_orders'), { search: 'name:1001', query: 'mutation { x }', body: { query: 'mutation { y }' } });
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.request.body).toEqual({ query: operation('list_orders').graphql, variables: { search: 'name:1001' } });
    expect(displayRequest(setUp(false), plan.request).headers['x-shopify-access-token']).toMatch(/•|\*|hidden/i);
  });
});

describe('Shopify: the sign-in', () => {
  it('exchanges the id and secret in the main process; what is released is the token and neither of them', async () => {
    await enter();
    const released = await secrets.resolve('shopify', 'assistant', settings);
    expect(released.value).toEqual({ apiKey: shop.tokens[0] });
    expect(JSON.stringify(released)).not.toContain(CLIENT.secret);
    expect(shop.requests).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(shop.requests[0]!.body))).toEqual({ grant_type: 'client_credentials', client_id: CLIENT.id, client_secret: CLIENT.secret });
    expect(JSON.stringify(audit)).not.toContain(CLIENT.secret);
    expect(JSON.stringify(audit)).not.toContain(shop.tokens[0]);
    for (const file of await readdir(dir)) expect(await readFile(join(dir, file), 'utf8')).not.toContain(CLIENT.secret);
  });

  it('uses a token again for an hour, shares one between calls at the same time and bots with the same secret, and none with another secret', async () => {
    await enter();
    const both = await Promise.all([secrets.resolve('shopify', 'assistant', settings), secrets.resolve('shopify', 'assistant', settings)]);
    expect(both.map((entry) => entry.value?.apiKey)).toEqual([shop.tokens[0], shop.tokens[0]]);
    now += 59 * 60_000;
    await secrets.resolve('shopify', 'assistant', settings);
    expect(shop.tokens).toHaveLength(1);
    now += 2 * 60_000;
    await secrets.resolve('shopify', 'assistant', settings);
    expect(shop.tokens).toHaveLength(2);
    // Another bot that was given the same id and secret uses the same token; one that was given none gets none.
    settings = { ...settings, bots: [...settings.bots, ...['second', 'third'].map((id) => ({ ...settings.bots[0]!, id, name: id }))] };
    await secrets.set('shopify', 'second', { basic: { username: CLIENT.id, password: CLIENT.secret } }, settings);
    expect((await secrets.resolve('shopify', 'second', settings)).value).toEqual({ apiKey: shop.tokens[1] });
    expect(await secrets.resolve('shopify', 'third', settings)).toEqual({ value: null, reason: 'needs-sign-in' });
    expect(shop.tokens).toHaveLength(2);
    await enter({ id: CLIENT.id, secret: 'another-secret-entirely' });
    expect(await secrets.resolve('shopify', 'assistant', settings)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('a refusal is not remembered: once the cause is gone the next call works', async () => {
    await enter();
    shop.tokenError = 'app_not_installed';
    expect((await secrets.resolve('shopify', 'assistant', settings)).value).toBeNull();
    delete shop.tokenError;
    expect((await secrets.resolve('shopify', 'assistant', settings)).value).toEqual({ apiKey: shop.tokens[0] });
  });

  it('tells the owner which of the documented causes it is, and never what the service wrote', async () => {
    await enter();
    for (const why of ['shop_not_permitted', 'app_not_installed', 'application_cannot_be_found'] as const) {
      shop.tokenError = why;
      expect(await secrets.checkToken('shopify', 'assistant')).toEqual({ problem: why });
    }
    shop.tokenError = 'something_new <script>';
    expect(await secrets.checkToken('shopify', 'assistant')).toEqual({ problem: 'refused' });
    for (const words of Object.values(TOKEN_REFUSED)) expect(words).toMatch(/\.$/);
  });

  it('a check asks for a new token, so rights that were just added count, and names the ones still missing', async () => {
    await enter();
    shop.scopes = 'read_orders,write_products';
    const first = await secrets.checkToken('shopify', 'assistant');
    expect(first).toEqual({ scopes: ['read_orders', 'write_products'] });
    expect(missingScopes(shopify, presetOperations(shopify, false), ['read_orders', 'write_products'])).toEqual(['read_inventory', 'read_locations', 'read_customers']);
    expect(missingScopes(shopify, presetOperations(shopify, true), ['write_orders', 'write_products', 'write_inventory', 'read_locations', 'read_customers'])).toEqual([]);
    shop.scopes = 'read_orders';
    expect(await secrets.checkToken('shopify', 'assistant')).toEqual({ scopes: ['read_orders'] });
    expect(shop.tokens).toHaveLength(2);
  });

  it('the secret goes to the connection\'s own origin only: nowhere for a token path elsewhere, plain http or a tunnel', async () => {
    const good = setUp(false);
    expect(tokenAddress(good)).toEqual({ url: `${shop.origin}/admin/oauth/access_token`, listed: true });
    expect(tokenAddress({ ...good, allowedHosts: [] })).toBeNull();
    expect(tokenAddress({ ...good, baseUrl: 'https://mill-lane.myshopify.com/admin/api/2026-10', allowedHosts: [] })).toEqual({ url: 'https://mill-lane.myshopify.com/admin/oauth/access_token', listed: false });
    expect(tokenAddress({ ...good, tunnel: { host: 'gate.example.test', port: 22, username: 't', auth: 'key', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` } })).toBeNull();
    for (const tokenPath of ['//evil.example/x', '/\\evil.example', 'https://evil.example/x', '/a/../b', '/a?b', '']) expect(HttpApiConnector.safeParse({ ...good, auth: { ...good.auth, tokenPath } }).success, tokenPath).toBe(false);
    // An address the owner did not list by name goes the guarded way, which refuses one inside their network.
    let guarded = 0;
    const answer = await requestToken({ ...good, baseUrl: 'https://mill-lane.myshopify.com/admin/api/2026-10', allowedHosts: [] }, CLIENT, { listedFetch: never, guardedFetch: () => ((guarded += 1), Promise.reject(new Error('refused'))) });
    expect([answer, guarded]).toEqual([{ ok: false, why: 'unreachable' }, 1]);
  });

  it('an address the owner listed is held to the rules of every other call: unencrypted only inside their network, and never where a cloud keeps its keys', async () => {
    const at = (host: string, scheme = 'http'): HttpApiConnector => ({ ...setUp(false), baseUrl: `${scheme}://${host}/admin/api/2026-10`, allowedHosts: [host] });
    const looked: string[] = [];
    const answers: Record<string, string> = { 'shop.example.test': '93.184.216.34', 'nas.example.test': '169.254.169.254' };
    const listedFetch = createGuardedFetch({ allowLoopback: false, ownNetwork: true, lookup: (name) => (looked.push(name), Promise.resolve([{ address: answers[name] ?? '127.0.0.1' }])) });
    const ask = (connector: HttpApiConnector): ReturnType<typeof requestToken> => requestToken(connector, CLIENT, { listedFetch, guardedFetch: never }, 2_000);
    expect(await ask(at('shop.example.test'))).toEqual({ ok: false, why: 'not-allowed' });
    expect(await ask(at('8.8.8.8'))).toEqual({ ok: false, why: 'not-allowed' });
    expect(await ask(at('169.254.169.254'))).toEqual({ ok: false, why: 'unreachable' });
    expect(await ask(at('nas.example.test', 'https'))).toEqual({ ok: false, why: 'unreachable' });
    expect(looked).toEqual(['shop.example.test', 'nas.example.test']);
    // A name of the owner's own that leads to a machine of theirs is what the list is for.
    expect(await ask(at(`localshop.test:${new URL(shop.origin).port}`))).toMatchObject({ ok: true });
  });

  it('what the owner takes away while the token is being asked for is not handed out at the end', async () => {
    const whole = settings;
    const ways: [string, () => unknown][] = [
      ['switched off', () => (settings = { ...whole, connectors: whole.connectors.map((entry) => ({ ...entry, enabled: false })) })],
      ['taken from the bot', () => (settings = { ...whole, bots: whole.bots.map((bot) => ({ ...bot, tools: [] })) })],
      ['pointed elsewhere', () => (settings = { ...whole, connectors: whole.connectors.map((entry) => ({ ...entry, baseUrl: 'https://other.myshopify.com/admin/api/2026-10' }) as HttpApiConnector) })],
      ['key removed', () => secrets.remove('shopify', 'assistant')],
    ];
    for (const [name, takeAway] of ways) {
      settings = whole;
      await enter();
      let reached = (): void => undefined;
      let answerNow = (): void => undefined;
      const atService = new Promise<void>((resolve) => (reached = resolve));
      const answered = new Promise<void>((resolve) => (answerNow = resolve));
      tokenFetch = async () => {
        reached();
        await answered;
        return new Response(JSON.stringify({ access_token: 'made-just-now', expires_in: 3600 }));
      };
      const waiting = secrets.resolve('shopify', 'assistant', settings);
      await atService;
      await takeAway();
      answerNow();
      expect(await waiting, name).toEqual({ value: null, reason: 'not-granted' });
      tokenFetch = undefined;
      await secrets.remove('shopify', 'assistant');
    }
    // Nor does the owner's own check send the secret for a connection that is off, or for a bot that may not use it.
    settings = whole;
    await enter();
    const before = shop.requests.length;
    for (const off of [{ ...whole, connectors: whole.connectors.map((entry) => ({ ...entry, enabled: false })) }, { ...whole, bots: whole.bots.map((bot) => ({ ...bot, tools: [] })) }]) {
      settings = off;
      expect(await secrets.checkToken('shopify', 'assistant')).toBeNull();
    }
    expect(shop.requests).toHaveLength(before);
  });

  it('a token address that is down reads as "not answering", and never as "nothing is saved"', async () => {
    await enter();
    tokenFetch = () => Promise.resolve(new Response('busy', { status: 503 }));
    expect(await secrets.resolve('shopify', 'assistant', settings)).toEqual({ value: null, reason: 'not-answering' });
    const r = rig();
    const told = await r.execute('assistant', 'shopify__shop', {});
    expect([told.ok, told.modelText]).toEqual([false, expect.stringMatching(/not answering right now: the address where this connection signs in/)]);
    expect(told.modelText).not.toContain('need to be entered');
    expect(await r.service.verify('shopify', 'assistant')).toMatchObject({ ok: false, message: expect.stringContaining('did not answer when asked to sign in') as unknown });
    // The agent host stops waiting for the main process after a time of its own. The exchange has to end before that.
    expect(REQUEST_TIMEOUT_MS).toBeLessThan(DEFAULT_CONTROL_TIMEOUT_MS);
  });

  it('is entered again when the shop, the token address or the header changes', () => {
    const good = setUp(false);
    const base = connectorBinding(good, 'assistant');
    const auth = good.auth as Extract<HttpApiConnector['auth'], { type: 'client-credentials' }>;
    for (const other of [{ ...good, baseUrl: 'https://other.myshopify.com/admin/api/2026-10' }, { ...good, auth: { ...auth, tokenPath: '/other' } }, { ...good, auth: { ...auth, header: 'X-Other' } }]) expect(connectorBinding(other, 'assistant')).not.toBe(base);
  });
});

describe('Shopify: what a bot is given', () => {
  it('orders arrive as records with plain amounts, and say how to get the next ones', async () => {
    await enter();
    const answer = (await rig().execute('assistant', 'shopify__list_orders', { search: 'financial_status:paid', limit: 5 })).modelText;
    for (const value of ['{"more":true,"after":"cursor-1"}', '"currentTotalPriceSet":"59.00 EUR"', '"customer":{"displayName":"Ada Miller"}', '"lineItems":[{"title":"Oak stool","sku":"OAK-1","quantity":1}]']) expect(answer).toContain(value);
    for (const value of ['null', 'requestedQueryCost', 'nodes', shop.tokens[0]!, CLIENT.secret]) expect(answer).not.toContain(value);
    expect(JSON.parse(asked()[0]!.body)).toMatchObject({ variables: { search: 'financial_status:paid', limit: 5 } });
    expect((await rig().execute('assistant', 'shopify__list_orders', { search: 'name:none' })).modelText).toMatch(/\{"more":false\}\n\[\]/);
  });

  it('a "200 OK" that says no is a failure, each kind in its own words', async () => {
    await enter();
    const r = rig();
    const answers: [unknown, RegExp][] = [
      [{ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }, /called too often.*do not conclude that nothing was found/s],
      [{ data: { orders: null }, errors: [{ message: 'Access denied for orders field. Required access: `read_orders` access scope.', extensions: { code: 'ACCESS_DENIED' } }] }, /do not allow this.*read_orders/s],
      [{ data: null, errors: [{ message: 'This app is not approved to access the Customer object.' }] }, /do not allow this.*not approved/s],
      [{ errors: [{ message: 'Internal error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] }, /fault of its own/],
      [{ errors: [{ message: 'Variable $limit of type Int was provided invalid value' }] }, /rejected the request.*invalid value/s],
      ['<html>maintenance</html>', /not with the data this service sends/],
    ];
    for (const [answer, words] of answers) {
      shop.nextAnswer = answer;
      const result = await r.execute('assistant', 'shopify__list_orders', {});
      expect(result.ok, String(words)).toBe(false);
      expect(result.modelText).toMatch(words);
      expect(result.modelText).not.toContain('HTTP 4');
    }
    const none = await r.execute('assistant', 'shopify__get_order', { id: 'gid://shopify/Order/99' });
    expect([none.ok, none.modelText.includes('nothing exists')]).toEqual([false, true]);
  });

  it('fields the service withheld are named beside the data, so a gap is not read as "none"', () => {
    const answer = readGraphql(JSON.stringify({ data: { customers: { nodes: [{ id: 'gid://shopify/Customer/1', displayName: 'Ada', defaultEmailAddress: null }], pageInfo: { hasNextPage: false, endCursor: null } } }, errors: [{ message: 'This app is not approved to use the email field.' }] }), false);
    expect(answer).toEqual({ kind: 'data', text: '{"left_out_by_the_service":["This app is not approved to use the email field."]}\n{"more":false}\n{"id":"gid://shopify/Customer/1","displayName":"Ada"}' });
  });

  it('a change asks with the exact question and values, and nothing is sent on a no', async () => {
    await enter();
    const no = rig();
    await no.execute('assistant', 'shopify__set_order_note', { id: 'gid://shopify/Order/1', note: 'Ring twice' });
    expect(no.requests[0]).toMatchObject({ action: 'connector-write', alwaysAllowOffered: false, payload: { method: 'POST', body: { query: operation('set_order_note').graphql, variables: { id: 'gid://shopify/Order/1', note: 'Ring twice' } } } });
    expect(shop.requests).toEqual([]);
    const yes = await rig(approveOnce).execute('assistant', 'shopify__set_order_note', { id: 'gid://shopify/Order/1', note: 'Ring twice' });
    expect([yes.ok, yes.modelText.includes('Ring twice')]).toEqual([true, true]);
    expect(asked()).toHaveLength(1);
  });

  it('a change the service did not make is a failure, even though it answered "200 OK"', async () => {
    await enter();
    const change = { product_id: 'gid://shopify/Product/1', variant_id: 'gid://shopify/ProductVariant/1', location_id: 'gid://shopify/Location/1', change: -2 };
    const stale = await rig(approveOnce).execute('assistant', 'shopify__adjust_stock', { ...change, available_now: 9 });
    expect([stale.ok, stale.modelText.includes('no longer the one expected')]).toEqual([false, true]);
    const made = await rig(approveOnce).execute('assistant', 'shopify__adjust_stock', { ...change, available_now: 5 });
    expect([made.ok, made.modelText.includes('"inventoryQuantity": 3')]).toEqual([true, true]);
  });

  it('a change is called done only when the answer names what changed and holds no error', async () => {
    await enter();
    const root = (value: unknown, errors?: unknown): unknown => ({ data: { orderUpdate: value }, ...(errors !== undefined ? { errors } : {}) });
    const order = { id: 'gid://shopify/Order/1', note: 'Ring twice' };
    const internal = [{ message: 'Internal error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }];
    const throttled = [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }];
    const unknown = /It is not known whether the change was made: check with a read/;
    let deep = '1';
    for (let level = 0; level < 20_000; level += 1) deep = `[${deep}]`;
    const cases: [string, unknown, RegExp][] = [
      ['an error beside an empty result', root({ order: null, userErrors: [] }, internal), unknown],
      ['too many calls, beside a result', root({ order: null, userErrors: [] }, throttled), unknown],
      ['an error beside a full result', root({ order, userErrors: [] }, internal), unknown],
      ['an error that is one object', root({ order, userErrors: [] }, { message: 'Something broke' }), /Something broke/],
      ['nothing named', root({ order: null, userErrors: [] }), unknown],
      ['no result at all', root(null), unknown],
      ['the reason as one object', root({ order: null, userErrors: { message: 'Note is too long' } }), /rejected the request.*Note is too long/s],
      ['a failure inside the result', root(null, [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' }, path: ['orderUpdate', 'order', 'name'] }]), unknown],
      ['refused before it ran', root(null, [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' }, path: ['orderUpdate'] }]), /do not allow this/],
      ['refused for being too many', { errors: throttled }, /The change was not made/],
      ['lists within lists', `{"data":{"orderUpdate":${deep}}}`, unknown],
    ];
    for (const [name, answer, words] of cases) {
      shop.nextAnswer = answer;
      const result = await rig(approveOnce).execute('assistant', 'shopify__set_order_note', { id: order.id, note: order.note });
      expect(result.ok, name).toBe(false);
      expect(result.modelText, name).toMatch(words);
      expect(result.modelText, name).not.toContain('internal error');
    }
    shop.nextAnswer = root({ order, userErrors: [] });
    expect((await rig(approveOnce).execute('assistant', 'shopify__set_order_note', { id: order.id, note: order.note })).ok).toBe(true);
  });

  it('two changes at the one address of the shop do not look alike in the line that names them', async () => {
    const r = rig();
    await r.execute('assistant', 'shopify__set_price', { product_id: 'gid://shopify/Product/1', variant_id: 'gid://shopify/ProductVariant/1', price: '0.01' });
    await r.execute('assistant', 'shopify__set_order_note', { id: 'gid://shopify/Order/1', note: `Ring\n${'x'.repeat(400)}` });
    const [price, note] = r.requests.map((request) => request.summary);
    expect(price).toMatch(/^Shopify: set price, POST http\S+\/graphql\.json with \{.*"0\.01"/);
    expect(note).toMatch(/^Shopify: set order note, POST http\S+\/graphql\.json with \{"id":"gid:\/\/shopify\/Order\/1","note":"Ring\\nx+…$/);
  });

  it('nothing after a "?" in the address of the connection goes along: it could hold a second question', async () => {
    await enter();
    const connector = setUp(false, { baseUrl: `${shop.origin}/admin/api/2026-10?query=mutation{orderDelete}` });
    const plan = planRequest(connector, connector.operations.find((entry) => entry.name === 'shop')!, {});
    expect(plan.ok && plan.request.url).toBe(`${shop.origin}/admin/api/2026-10/graphql.json`);
  });

  it('the owner\'s test shows no status the shop did not send', async () => {
    await enter();
    shop.nextAnswer = { data: null, errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }] };
    const result = await rig().service.testCall({ connectorId: 'shopify', botId: 'assistant', tool: 'shopify__shop', args: {} });
    expect([result.ok, result.message, result.response?.status]).toEqual([false, 'The service did not accept the sign-in details.', 200]);
  });

  it('an id of another kind is not sent', async () => {
    await enter();
    // Shopify would add the tags to whatever the id names, a customer included.
    for (const id of ['gid://shopify/Customer/1', '1001', 'gid://shopify/Order']) {
      const r = rig(approveOnce);
      const result = await r.execute('assistant', 'shopify__add_order_tags', { id, tags: ['gift'] });
      expect([result.ok, result.modelText.includes('must begin with gid://shopify/Order/'), r.requests.length, shop.requests.length], id).toEqual([false, true, 0, 0]);
    }
  });

  it('a wrong page is not a working connection', async () => {
    await enter();
    const r = rig();
    expect(await r.service.verify('shopify', 'assistant')).toMatchObject({ ok: true });
    shop.nextAnswer = '<html>';
    expect(await r.service.verify('shopify', 'assistant')).toMatchObject({ ok: false });
  });
});

describe('Shopify: what the owner types', () => {
  it('takes the shop\'s name at Shopify in every form it is copied in, and no other address', () => {
    const baseUrl = 'https://mill-lane.myshopify.com/admin/api/2026-10';
    for (const typed of ['mill-lane', 'mill-lane.myshopify.com', 'https://Mill-Lane.myshopify.com/', 'https://mill-lane.myshopify.com/admin/orders', 'https://admin.shopify.com/store/mill-lane/orders?x=1', 'http://mill-lane.myshopify.com']) expect(shopAddress(shopify, typed), typed).toEqual({ ok: true, baseUrl });
    for (const typed of ['', 'www.mill-lane.example', 'https://evil.example/mill-lane.myshopify.com', 'mill-lane.myshopify.com.evil.example', 'a@b.myshopify.com', 'mill lane', 'https://admin.shopify.com']) expect(shopAddress(shopify, typed).ok, typed).toBe(false);
    expect(shopAddressShown(baseUrl)).toBe('https://mill-lane.myshopify.com');
  });

  it('says so when it is an old token, the number of the app, or the wrong box', () => {
    const problem = (username: string, secret: string): string | null => keyProblem(shopify, { username, secret });
    expect(problem(CLIENT.id, CLIENT.secret)).toBeNull();
    expect(problem(CLIENT.id, ['shpat', 'abc123abc123'].join('_'))).toContain('older kind');
    expect(problem('123456789', CLIENT.secret)).toContain('number of the app');
    expect(problem(CLIENT.secret, CLIENT.id)).toContain('box for the Client ID');
    expect(problem('', '')).not.toBeNull();
  });
});
