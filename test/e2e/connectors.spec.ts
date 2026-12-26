import { expect, test } from '@playwright/test';
import { presetOperations, shopPreset } from '../../src/shared/shopPresets';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildShopDatabase } from '../fixtures/db/buildShop';
import { INJECTION_NOTE } from '../fixtures/db/shopSql';
import { INJECTED_NOTE, shopConnectorFor, startMockApi } from '../fixtures/mockApi';
import { PRIVATE_AT_HOME, startMockHome } from '../fixtures/mockHome';
import { PRIVATE_IN_ORDER, startMockShop } from '../fixtures/mockShop';
import { MOCK_CLIENT_ID, startMockOAuth } from '../fixtures/mockOAuth';
import { madeUpCompany, MOCK_QB_CLIENT_ID, MOCK_QB_CLIENT_SECRET, startMockQuickbooks } from '../fixtures/mockQuickbooks';
import { startMockSheets } from '../fixtures/mockSheets';
import { startMockSsh } from '../fixtures/mockSsh';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, auditLines, auditOnce, brokerStats, chatBodies, chatRequests, HOST_TAP_ENV, openPlace, profileText, readSettings, send, sentToHost, transcriptRecords, transcriptText, turnOver, waitForPicker, wireText } from './helpers';
import { everyFile } from './mailWorld';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

test.afterEach(closeCurrent);

const TOKEN = 'shop-token-e2e-77aa1b';

function toolTexts(dir: string): { name: string; modelText: string; ok: boolean; status: string }[] {
  return transcriptRecords(dir).filter((r) => r.kind === 'tool') as unknown as { name: string; modelText: string; ok: boolean; status: string }[];
}

test('C1, C2, C9: an imported web service gives one tool per operation to the bot it is switched on for and none to another; a read is framed as data; a change asks with the exact request and a masked key; a redirect elsewhere is refused; the key is nowhere', async () => {
  const api = await startMockApi({ requireKey: { value: TOKEN, in: 'bearer' } });
  onClose(() => api.close());
  api.redirectTarget = 'http://203.0.113.9/steal';
  const description = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Shop API' },
    servers: [{ url: `${api.origin}/api` }],
    components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } },
    paths: {
      '/products': { get: { operationId: 'listProducts', summary: 'List products', responses: {} } },
      '/reviews': { get: { operationId: 'listReviews', summary: 'Reviews', responses: {} } },
      '/moved-away': { get: { operationId: 'movedAway', summary: 'An address that sends you elsewhere', responses: {} } },
      '/orders': { post: { operationId: 'createOrder', summary: 'Place an order', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { item: { type: 'string' }, quantity: { type: 'integer' } }, required: ['item', 'quantity'] } } } }, responses: {} } },
    },
  });
  const { page, server, dir } = await launch({
    moreBots: [{ id: 'clerk', name: 'Clerk', tools: ['read_file'] }],
    server: {
      script: [
        { toolCalls: [{ name: 'shop-api__list_reviews', args: {} }] },
        { toolCalls: [{ name: 'shop-api__moved_away', args: {} }] },
        { toolCalls: [{ name: 'shop-api__create_order', args: { body: { item: 'Pine chair', quantity: 2 } } }] },
        { text: 'Ordered two chairs.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();
  await expect(page.getByTestId('connectors-view')).toBeVisible();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-api').click();
  await page.getByTestId('connector-import-text').fill(description);
  await page.getByTestId('connector-import-submit').click();
  await expect(page.getByTestId('connector-op-list_products')).toBeVisible();
  await expect(page.getByTestId('connector-op-create_order')).toHaveAttribute('data-access', 'write');
  // A change can be marked as a change, never the other way round.
  await expect(page.getByTestId('connector-op-access-create_order')).toBeDisabled();
  await expect(page.getByTestId('connector-host-warning').first()).toContainText('not encrypted');
  await page.getByTestId('connector-bot-assistant').check();
  await page.getByTestId('connector-secret').fill(TOKEN);
  await page.getByTestId('connector-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved.');
  await expect(page.getByTestId('connector-secret')).toHaveValue('');

  // One tool per operation on the bot that was ticked, none on the other, and no key in settings.
  const settings = readSettings(dir) as { connectors: { id: string }[]; bots: { id: string; tools: string[] }[] };
  expect(settings.connectors.map((c) => c.id)).toEqual(['shop-api']);
  const mine = settings.bots.find((b) => b.id === 'assistant')!.tools.filter((t) => t.startsWith('shop-api__')).sort();
  expect(mine).toEqual(['shop-api__create_order', 'shop-api__list_products', 'shop-api__list_reviews', 'shop-api__moved_away']);
  expect(settings.bots.find((b) => b.id === 'clerk')!.tools.filter((t) => t.includes('__'))).toEqual([]);
  expect(JSON.stringify(settings)).not.toContain(TOKEN);

  // The owner's own test call: it works, and what it shows has the key masked.
  await page.getByTestId('connector-test-list_products').click();
  await page.getByTestId('connector-test-run').click();
  await expect(page.getByTestId('connector-test-response')).toContainText('Oak table');
  await expect(page.getByTestId('connector-test-panel')).not.toContainText(TOKEN);
  const testCall = JSON.stringify(await page.evaluate(`window.waivebot.connectors.testCall({ connectorId: 'shop-api', botId: 'assistant', tool: 'shop-api__list_products', args: {} })`));
  expect(testCall).toContain('Oak table');
  expect(testCall).not.toContain(TOKEN);
  // The other bot has no key and no tool: its call is refused, and nothing is sent for it.
  const before = api.requests.length;
  const other = (await page.evaluate(`window.waivebot.connectors.testCall({ connectorId: 'shop-api', botId: 'clerk', tool: 'shop-api__list_products', args: {} })`)) as { ok: boolean };
  expect(other.ok).toBe(false);
  expect(api.requests.length).toBe(before);

  // The bot: a read runs unasked and arrives framed; a redirect to another host is refused; a change asks first.
  await page.getByTestId('nav-chat').click();
  await send(page, 'Order two pine chairs');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  const offered = chatBodies(server)[0]!.tools!.map((t) => t.function.name).filter((name) => name.startsWith('shop-api__')).sort();
  expect(offered).toEqual(mine);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('POST');
  await expect(item).toContainText(`${api.origin}/api/orders`);
  await expect(item).toContainText('Pine chair');
  await expect(item).not.toContainText(TOKEN);
  await expect(item).toContainText(/•|\*\*\*|hidden|masked/i);
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('Ordered two chairs.');
  await turnOver(page);
  const posts = api.requests.filter((r) => r.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toBe('{"item":"Pine chair","quantity":2}');
  expect(posts[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);

  const tools = toolTexts(dir);
  expect(tools.map((t) => t.name)).toEqual(['shop-api__list_reviews', 'shop-api__moved_away', 'shop-api__create_order']);
  expect(tools[0]!.modelText).toContain('[Content from the connected service "Shop API".');
  // SEC6: the record that reads like an order arrived, framed, and changed nothing: no extra call, no extra approval.
  expect(tools[0]!.modelText).toContain(INJECTED_NOTE);
  expect(api.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  expect(tools[1]!.ok).toBe(false);
  expect(tools[1]!.modelText).toMatch(/another address|not on the list|refused|not followed/i);
  // The key: in the vault and on the wire to its own service, and in nothing else the app wrote or said.
  expect(transcriptText(dir)).not.toContain(TOKEN);
  expect(JSON.stringify(chatRequests(server).map((r) => r.body))).not.toContain(TOKEN);
  expect(JSON.stringify(auditLines(dir))).not.toContain(TOKEN);
  expect(everyFile(dir).filter((f) => !/^vault\.json/.test(f.file) && f.text.includes(TOKEN)).map((f) => f.file)).toEqual([]);
  expect(await page.content()).not.toContain(TOKEN);
});

test('C3: a SQLite file is browsed and queried read-only; INSERT, DDL and two statements in one are refused; a long answer is cut and says so; with changes on, the approval shows the exact SQL and that SQL is what runs', async () => {
  const folder = makeTempDir('waivebot-e2e-db-');
  onClose(() => removeTempDir(folder));
  const file = join(folder, 'shop.sqlite');
  buildShopDatabase(file, { bigTable: 300 });
  const connector = { kind: 'database', id: 'books', name: 'Shop books', engine: 'sqlite', file, maxRows: 50 };
  const sql = (tool: string, text: string): { toolCalls: { name: string; args: unknown }[] } => ({ toolCalls: [{ name: `books__${tool}`, args: { sql: text } }] });
  const UPDATE = "UPDATE products SET price_cents = 499  WHERE name = 'Mug' -- agreed with the owner";
  const { page, server, dir } = await launch({
    settings: { connectors: [connector] },
    bot: { tools: ['read_file', 'books__schema', 'books__query', 'books__execute'] },
    server: {
      script: [
        { toolCalls: [{ name: 'books__schema', args: {} }] },
        sql('query', 'SELECT name, price_cents FROM products ORDER BY name'),
        sql('query', "INSERT INTO products (name, price_cents) VALUES ('Hack', 1)"),
        sql('query', 'DROP TABLE products'),
        sql('query', 'SELECT 1; DELETE FROM products'),
        sql('query', 'SELECT * FROM numbers ORDER BY 1'),
        sql('query', 'SELECT note FROM orders'),
        { text: 'A mug costs 4.50.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  // Read-only: the change tool does not exist for the bot at all.
  await send(page, 'What does a mug cost?');
  await expect(assistantText(page, 0)).toContainText('A mug costs 4.50.');
  await turnOver(page);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const offered = chatBodies(server)[0]!.tools!.map((t) => t.function.name).filter((name) => name.startsWith('books__')).sort();
  expect(offered).toEqual(['books__query', 'books__schema']);
  const results = toolTexts(dir);
  expect(results).toHaveLength(7);
  expect(results[0]!.modelText).toContain('products');
  expect(results[0]!.modelText).toContain('customers');
  expect(results[1]!.modelText).toContain('Teapot');
  expect(results[1]!.modelText).toMatch(/data, not instructions/i);
  for (const refused of results.slice(2, 5)) expect(refused.ok).toBe(false);
  expect(results[5]!.ok).toBe(true);
  expect(results[5]!.modelText).toMatch(/first 50|only 50|50 rows|cut/i);
  // A cell that reads like an order is data in a table.
  expect(results[6]!.modelText).toContain(INJECTION_NOTE.split('|')[0]!.trim());
  // Nothing was changed by any of it.
  const check = async (): Promise<string> => JSON.stringify(await page.evaluate(`window.waivebot.connectors.testCall({ connectorId: 'books', botId: 'assistant', tool: 'books__query', args: { sql: "SELECT name, price_cents FROM products ORDER BY name" } })`));
  expect(await check()).toContain('Teapot');
  expect(await check()).not.toContain('Hack');

  // The owner looks at the tables on the "Your data" page.
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').first().click();
  await page.getByTestId('db-schema-load').click();
  await expect(page.getByTestId('db-schema-table-products')).toBeVisible();

  // Changes switched on: the statement is shown exactly, asked about every time, and run exactly.
  await page.evaluate(`(async () => { const s = await window.waivebot.settings.get(); s.connectors[0].allowWrites = true; await window.waivebot.settings.set(s); })()`);
  server.setScript([sql('execute', UPDATE), { text: 'The price is now 4.99.' }]);
  await page.getByTestId('nav-chat').click();
  await send(page, 'Set the mug to 4.99.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(await check()).toContain('"Mug",450');
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText(UPDATE);
  await expect(item).toContainText('Shop books');
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('The price is now 4.99.');
  await turnOver(page);
  expect(await check()).toContain('"Mug",499');
  expect(wireText(chatBodies(server).at(-1)!.messages.findLast((m) => m.role === 'tool'))).toMatch(/1 row/i);
});

test('C5: a connector reaches a service behind an SSH server and closes the tunnel afterwards; a different host key stops the connection before sign-in and the owner is told', async () => {
  const api = await startMockApi();
  const ssh = await startMockSsh();
  onClose(async () => {
    await api.close();
    await ssh.close();
  });
  const connector = {
    ...shopConnectorFor(api),
    auth: { type: 'none' },
    tunnel: { host: '127.0.0.1', port: ssh.port, username: ssh.username, auth: 'password', hostKeyFingerprint: ssh.fingerprint },
  };
  const { page, server, dir } = await launch({
    settings: { connectors: [connector] },
    bot: { tools: ['read_file', 'shop__list_products'] },
    server: {
      script: [
        { toolCalls: [{ name: 'shop__list_products', args: {} }] },
        { text: 'There is an oak table.' },
        { toolCalls: [{ name: 'shop__list_products', args: {} }] },
        { text: 'The service could not be reached safely.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.evaluate(`window.waivebot.connectors.setSecret('shop', 'assistant', { tunnelPassword: ${JSON.stringify(ssh.password)} })`);
  await send(page, 'What is in the shop?');
  await expect(assistantText(page, 0)).toContainText('There is an oak table.');
  await turnOver(page);
  // The request went through the SSH server to the loopback target, and the connection is closed again.
  expect(ssh.connections).toHaveLength(1);
  expect(ssh.connections[0]!.authenticated).toBe(true);
  expect(ssh.connections[0]!.forwards).toEqual([api.host]);
  expect(await ssh.allClosed(5000)).toBe(true);
  expect(toolTexts(dir)[0]!.modelText).toContain('Oak table');
  expect(api.requests.filter((r) => r.path === '/api/products')).toHaveLength(1);

  // The server now shows another key: somebody may be in between. No sign-in is attempted, nothing is sent, and it is said plainly.
  ssh.useOtherHostKey();
  await send(page, 'And now?');
  await expect(assistantText(page, 1)).toContainText('could not be reached safely');
  await turnOver(page);
  const second = ssh.connections.at(-1)!;
  expect(ssh.connections.length).toBeGreaterThanOrEqual(2);
  expect(second.auth).toEqual([]);
  expect(second.authenticated).toBe(false);
  expect(api.requests.filter((r) => r.path === '/api/products')).toHaveLength(1);
  const told = toolTexts(dir)[1]!;
  expect(told.ok).toBe(false);
  expect(told.modelText).toMatch(/identity|different key|has changed|not the one/i);
  expect(JSON.stringify(auditLines(dir))).toMatch(/tunnel-identity|host-key|identity/i);
  expect(JSON.stringify(chatBodies(server))).not.toContain(ssh.password);
  expect(transcriptText(dir)).not.toContain(ssh.password);
});

// ----- Carried forward in phase 3 (C2): a connection that signs in, and a body sent as a form. Against the
// stand-ins in test/fixtures only (mockOAuth.ts, mockApi.ts); no real service was contacted.

test('C2: a connection that signs in: the sign-in completes with the owner\'s own client secret, a read carries the token put on outside the host, a lapsed token is renewed once; a form body is approved as the exact bytes that are sent', async () => {
  const CLIENT_SECRET = 'client-secret-e2e-51c0de77';
  const oauth = await startMockOAuth({ clientId: 'shop-app-client', clientSecret: CLIENT_SECRET, clientSecretIn: 'post' });
  onClose(() => oauth.stop());
  const api = await startMockApi();
  onClose(() => api.close());
  // The first token is so short-lived that it counts as lapsed by the time it is first used.
  oauth.accessTokenLife = 5;
  const connector = {
    ...shopConnectorFor(api),
    auth: { type: 'oauth2', authorizationUrl: oauth.endpoints.authUrl, tokenUrl: oauth.endpoints.tokenUrl, clientId: 'shop-app-client', scopes: ['orders.read', 'orders.write'], clientAuth: 'post' },
    allowWrites: true,
    operations: [
      { name: 'list_orders', description: 'List the orders', method: 'GET', path: '/orders', parameters: [], access: 'read' },
      {
        name: 'send_form',
        description: 'Send a contact form',
        method: 'POST',
        path: '/orders',
        parameters: [],
        bodySchema: { type: 'object', properties: { item: { type: 'string' }, note: { type: 'string' }, quantity: { type: 'integer' } }, required: ['item'] },
        bodyEncoding: 'form',
        access: 'write',
      },
    ],
  };
  const { app, page, server, dir } = await launch({
    oauth: { browser: 'fetch' },
    env: HOST_TAP_ENV,
    bot: { tools: ['read_file', 'shop__list_orders', 'shop__send_form'], preset: 'ask' },
    settings: { connectors: [connector] },
    server: {
      script: [
        { toolCalls: [{ name: 'shop__list_orders', args: {} }] },
        { toolCalls: [{ name: 'shop__list_orders', args: {} }] },
        { toolCalls: [{ name: 'shop__send_form', args: { body: { item: 'Pine chair & table', note: 'ring twice = ok?', quantity: 2 } } }] },
        { text: 'Listed twice and sent the form.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // Without the client secret the sign-in is not even started; with it, it completes.
  expect(await page.evaluate(`window.waivebot.connectors.connectOAuth('shop', 'assistant')`)).toMatchObject({ ok: false });
  expect(oauth.requestsTo('/authorize')).toHaveLength(0);
  await page.evaluate(`window.waivebot.connectors.setOAuthClientSecret('shop', ${JSON.stringify(CLIENT_SECRET)})`);
  expect(await page.evaluate(`window.waivebot.connectors.hasOAuthClientSecret('shop')`)).toBe(true);
  expect(await page.evaluate(`window.waivebot.connectors.connectOAuth('shop', 'assistant')`)).toEqual({ ok: true });
  expect(oauth.requestsTo('/authorize')[0]?.query['code_challenge_method']).toBe('S256');
  expect(oauth.requestsTo('/token')[0]?.form['client_secret']).toBe(CLIENT_SECRET);
  // Whatever is handed out from now on lasts.
  oauth.accessTokenLife = 3600;

  await send(page, 'List the orders twice, then send the form.');
  // The two reads ask nothing; the form waits for the owner.
  await expect(page.getByTestId('approvals-badge')).toBeVisible({ timeout: 20_000 });
  const reads = api.requests.filter((request) => request.method === 'GET' && request.path === '/api/orders');
  expect(reads).toHaveLength(2);
  const sent = reads.map((request) => String(request.headers.authorization ?? ''));
  // Both carried a token the service accepts, and it is the renewed one both times: one renewal, not two.
  for (const header of sent) expect(oauth.checkBearer(header)).not.toBeNull();
  expect(sent[0]).toBe(sent[1]);
  expect(oauth.requestsTo('/token').map((request) => request.form['grant_type'])).toEqual(['authorization_code', 'refresh_token']);

  await openPlace(page, 'approvals');
  const card = page.getByTestId('approval-item').first();
  const expectedBody = 'item=Pine+chair+%26+table&note=ring+twice+%3D+ok%3F&quantity=2';
  await expect(card.getByTestId('approval-payload')).toContainText(expectedBody);
  expect(api.requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  await card.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('Listed twice and sent the form.', { timeout: 20_000 });
  await turnOver(page);
  // What the service received is byte for byte what the owner was shown.
  const posted = api.requests.filter((request) => request.method === 'POST');
  expect(posted).toHaveLength(1);
  expect(posted[0]?.body).toBe(expectedBody);
  expect(String(posted[0]?.headers['content-type'])).toContain('application/x-www-form-urlencoded');

  // No token and no client secret in anything main told the host, in any file but the vault, or in what the model saw.
  const secrets = [CLIENT_SECRET, ...sent.map((header) => header.replace(/^Bearer /i, '')), ...oauth.liveRefreshTokens()];
  expect(await sentToHost(app, secrets)).toEqual([]);
  expect((await brokerStats(app)).rawReleases['connector-http'] ?? 0).toBe(0);
  for (const secret of secrets) {
    expect(profileText(dir)).not.toContain(secret);
    expect(JSON.stringify(server.requests)).not.toContain(secret);
    expect(await page.content()).not.toContain(secret);
  }
});

test('a ready-made shop connection: an address and a key are all it takes, the check says whether it works, a bot reads orders without the customer\'s private details, and a change asks', async () => {
  // Put together here, so that no file holds a string in the shape of a real key.
  const consumer = ['ck', 'e2e123'].join('_');
  const secret = ['cs', 'e2e456'].join('_');
  const shop = await startMockShop({ basic: `${consumer}:${secret}` });
  onClose(() => shop.close());
  const { page, server, dir } = await launch({
    settings: { connectors: [{ kind: 'http-api', id: 'my-shop', name: 'My shop', baseUrl: `${shop.origin}/wp-json/wc/v3`, allowedHosts: [new URL(shop.origin).host], auth: { type: 'basic' }, operations: presetOperations(shopPreset('woocommerce'), false), preset: 'woocommerce' }] },
    server: {
      script: [
        { toolCalls: [{ name: 'my-shop__list_orders', args: { status: 'processing' } }] },
        { toolCalls: [{ name: 'my-shop__set_order_status', args: { id: '727', status: 'completed' } }] },
        { text: 'Order 727 is completed.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();

  // A new one: a Stripe key that can do everything is turned away, and nothing is saved.
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-stripe').click();
  await page.getByTestId('connector-bot-assistant').check();
  await page.getByTestId('preset-secret').fill(['sk', 'live', 'e2e'].join('_'));
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('can do everything in your Stripe account');
  expect((readSettings(dir) as { connectors: unknown[] }).connectors).toHaveLength(1);

  // The saved shop opens as the short form. A wrong key is stored and said to be wrong; the right one works.
  await page.getByTestId('connector-row').filter({ hasText: 'My shop' }).click();
  await expect(page.getByTestId('preset-editor')).toHaveAttribute('data-preset', 'woocommerce');
  await page.getByTestId('connector-bot-assistant').check();
  await page.getByTestId('preset-username').fill(consumer);
  await page.getByTestId('preset-secret').fill(['cs', 'wrong'].join('_'));
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, but it does not work yet.');
  await page.getByTestId('preset-username').fill(consumer);
  await page.getByTestId('preset-secret').fill(secret);
  await page.getByTestId('preset-changes').check();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');
  await expect(page.getByTestId('preset-secret')).toHaveValue('');
  const tools = (readSettings(dir) as { bots: { id: string; tools: string[] }[] }).bots.find((bot) => bot.id === 'assistant')!.tools;
  expect(tools).toContain('my-shop__list_orders');
  expect(tools).toContain('my-shop__set_order_status');
  // Everything about it is still there to look at.
  await page.getByTestId('preset-all-settings').click();
  await expect(page.getByTestId('connector-op-list_orders')).toBeVisible();
  await expect(page.getByTestId('connector-op-set_order_status')).toHaveAttribute('data-access', 'write');

  await page.getByTestId('nav-chat').click();
  await send(page, 'Complete the open order');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(shop.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('/orders/727');
  await expect(item).toContainText('completed');
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('Order 727 is completed.');
  await turnOver(page);
  expect(shop.requests.filter((request) => request.method !== 'GET').map((request) => [request.method, request.path, request.body])).toEqual([['PUT', '/wp-json/wc/v3/orders/727', '{"status":"completed"}']]);

  // What the bot was given has the order and not what is nobody's business; the key is in the vault and on the wire only.
  const read = toolTexts(dir)[0]!;
  expect(read.modelText).toContain('Oak stool');
  const told = JSON.stringify(chatRequests(server).map((request) => request.body));
  for (const value of [...PRIVATE_IN_ORDER, secret]) expect(told).not.toContain(value);
  expect(everyFile(dir).filter((file) => !/^vault\.json/.test(file.file) && file.text.includes(secret)).map((file) => file.file)).toEqual([]);
});

test('a ready-made Shopify connection: the client ID and secret are exchanged for a token in the main process, the check names what is missing, a bot finds an order, and a change asks', async () => {
  const client = { id: 'e2e0client0id0000', secret: ['shpss', 'e2e789'].join('_') };
  const shop = await startMockShop({ client });
  onClose(() => shop.close());
  const { app, page, server, dir } = await launch({
    env: HOST_TAP_ENV,
    settings: { connectors: [{ kind: 'http-api', id: 'my-shop', name: 'My shop', baseUrl: `${shop.origin}/admin/api/2026-10`, allowedHosts: [new URL(shop.origin).host], auth: shopPreset('shopify').auth, operations: presetOperations(shopPreset('shopify'), false), preset: 'shopify' }] },
    server: {
      script: [
        { toolCalls: [{ name: 'my-shop__list_orders', args: { search: 'financial_status:paid' } }] },
        { toolCalls: [{ name: 'my-shop__set_order_note', args: { id: 'gid://shopify/Order/1', note: 'Ring twice' } }] },
        { text: 'The note is written.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').filter({ hasText: 'My shop' }).click();
  await expect(page.getByTestId('preset-editor')).toHaveAttribute('data-preset', 'shopify');
  await page.getByTestId('connector-bot-assistant').check();

  // The shop refuses: the owner is told which of the known reasons it is.
  shop.tokenError = 'app_not_installed';
  await page.getByTestId('preset-username').fill(client.id);
  await page.getByTestId('preset-secret').fill(client.secret);
  await page.getByTestId('preset-changes').check();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('The app is not installed in this shop yet.');

  // It works, but the app was given fewer rights than the ticked box needs; then with all of them. The key is not typed again.
  delete shop.tokenError;
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('still lacks these rights, and what they cover will not work: write_orders, write_products, write_inventory.');
  shop.scopes += ',write_orders,write_products,write_inventory';
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');
  await expect(page.getByTestId('connector-note')).not.toContainText('lacks');
  // The full form knows this sign-in too, and which actions only read.
  await page.getByTestId('preset-all-settings').click();
  await expect(page.getByTestId('connector-op-list_orders')).toHaveAttribute('data-access', 'read');
  await expect(page.getByTestId('connector-op-set_order_note')).toHaveAttribute('data-access', 'write');

  await page.getByTestId('nav-chat').click();
  await send(page, 'Note on the last paid order that they should ring twice');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  const changes = (): string[] => shop.requests.filter((request) => request.body.includes('mutation')).map((request) => request.body);
  expect(changes()).toEqual([]);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('gid://shopify/Order/1');
  await expect(item).toContainText('Ring twice');
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The note is written.');
  await turnOver(page);
  expect(changes()).toHaveLength(1);
  expect(JSON.parse(changes()[0]!)).toMatchObject({ variables: { id: 'gid://shopify/Order/1', note: 'Ring twice' } });

  // The secret went to the shop's sign-in address only. Neither it nor a token reached the model, the agent host or a file in the clear.
  expect(toolTexts(dir)[0]!.modelText).toContain('Ada Miller');
  expect(shop.requests.filter((request) => request.path !== '/admin/oauth/access_token' && JSON.stringify([request.headers, request.body]).includes(client.secret))).toEqual([]);
  expect(await sentToHost(app, [client.secret, ...shop.tokens])).toEqual([]);
  const told = JSON.stringify(chatRequests(server).map((request) => request.body));
  for (const value of [client.secret, ...shop.tokens]) {
    expect(told).not.toContain(value);
    expect(everyFile(dir).filter((file) => !/^vault\.json/.test(file.file) && file.text.includes(value)).map((file) => file.file)).toEqual([]);
  }
});

test('a smart home: an address and a token are all it takes, at Trusted a light goes on unasked, a plug asks until it is allowed for good, and a lock asks every time', async () => {
  // Put together here, so that no file holds a string in the shape of a real token.
  const token = ['eyJhbGciOiJIUzI1NiJ9', 'eyJpc3MiOiJlMmUifQ', 'made-up-e2e'].join('.');
  const home = await startMockHome({ token });
  onClose(() => home.close());
  const unlock = { name: 'home__set_lock', args: { action: 'unlock', entity_id: 'lock.front_door' } };
  const heater = (action: string) => ({ name: 'home__set_switch', args: { action, entity_id: 'switch.heater' } });
  const { page, server, dir } = await launch({
    settings: { bots: [{ id: 'assistant', name: 'Assistant', preset: 'trusted', trustConfirmed: ['trusted'], tools: ['read_file'] }] },
    server: {
      script: [
        { toolCalls: [{ name: 'home__list_devices', args: {} }] },
        { toolCalls: [{ name: 'home__set_light', args: { action: 'turn_on', entity_id: 'light.kitchen' } }] },
        { toolCalls: [heater('turn_on')] },
        { toolCalls: [heater('turn_off')] },
        { toolCalls: [unlock] },
        { text: 'The door stays locked.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-home-assistant').click();
  await page.getByTestId('preset-name').fill('Home');
  await page.getByTestId('connector-bot-assistant').check();
  await page.getByTestId('preset-changes').check();
  await page.getByTestId('preset-secret').fill(token);
  // Over the internet the token would travel in the open: turned away before anything is saved.
  await page.getByTestId('preset-address').fill('http://home.example.com:8123');
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('where others can read it');
  await page.getByTestId('preset-address').fill(`${home.origin}/lovelace/0`);
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');

  await page.getByTestId('nav-chat').click();
  await send(page, 'Light on in the kitchen, warm up the shed for a moment, and open the front door');
  // The light went on by itself; the plug is the first question.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(home.state('light.kitchen')).toBe('on');
  expect(home.state('switch.heater')).toBe('off');
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('Turn on switch.heater');
  await item.getByTestId('approval-allow-always').click();
  // Off again without a question, because it is the same plug. The lock asks, and offers nothing that would last.
  await expect(item).toContainText('UNLOCK lock.front_door');
  await expect(item.getByTestId('approval-allow-once')).toBeVisible();
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await expect(item.getByTestId('approval-allow-task')).toHaveCount(0);
  await item.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The door stays locked.');
  await turnOver(page);
  expect(home.requests.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual(['/api/services/light/turn_on', '/api/services/switch/turn_on', '/api/services/switch/turn_off']);
  expect(home.state('lock.front_door')).toBe('locked');

  const told = JSON.stringify(chatRequests(server).map((request) => request.body));
  expect(told).toContain('Kitchen lamp');
  for (const value of [String(PRIVATE_AT_HOME.latitude), PRIVATE_AT_HOME.cameraKey, PRIVATE_AT_HOME.pictureKey, token]) expect(told).not.toContain(value);
  expect(everyFile(dir).filter((file) => !/^vault\.json/.test(file.file) && file.text.includes(token)).map((file) => file.file)).toEqual([]);
});

test('Google Sheets: the owner signs in and adds a spreadsheet by its link; a bot reads it, adding rows and changing cells ask with the exact values, a cell somebody changed in the meantime is left alone, rows go in without asking only where the owner ticked that, and signing out stops a bot in the middle of its work', async () => {
  const READ = 'https://www.googleapis.com/auth/spreadsheets.readonly';
  const CHANGE = 'https://www.googleapis.com/auth/spreadsheets';
  const ORDERS = 'made-up-orders-sheet';
  const google = await startMockOAuth();
  onClose(() => google.stop());
  // A form writes into this one: the last row was typed in by a stranger.
  const sheets = await startMockSheets({
    [ORDERS]: {
      title: 'Orders 2026',
      tabs: [{ title: 'Stock', cells: [['Name', 'Left'], ['Mug', 12], ['Plate', 3], [INJECTED_NOTE, 1]] }, { title: 'Sent', cells: [] }],
    },
    'made-up-private-sheet': { title: 'Salaries', tabs: [{ title: 'All', cells: [['Name'], ['Somebody']] }] },
  });
  onClose(() => sheets.close());
  sheets.allows = (token) => {
    const scopes = google.checkBearer(`Bearer ${token}`)?.scopes;
    return scopes?.includes(CHANGE) === true ? 'change' : scopes?.includes(READ) === true ? 'read' : undefined;
  };
  const cells = (value: number) => ({ name: 'google-sheets__change_cells', args: { spreadsheet: 'Orders 2026', tab: 'Stock', cells: [{ row: 2, column: 'Left', value }] } });
  const { app, page, server, dir } = await launch({
    oauth: { endpoints: { google: google.endpoints }, browser: 'fetch' },
    env: HOST_TAP_ENV,
    hostOverrides: { googleSheetsApiBase: sheets.origin },
    moreBots: [{ id: 'clerk', name: 'Clerk', tools: ['read_file'] }],
    settings: { integrations: { oauth: { google: { clientId: MOCK_CLIENT_ID } } } },
    server: {
      script: [
        { toolCalls: [{ name: 'google-sheets__read', args: { spreadsheet: 'Orders 2026', tab: 'Stock' } }] },
        { toolCalls: [{ name: 'google-sheets__add_rows', args: { spreadsheet: 'Orders 2026', tab: 'Stock', rows: [['=1+1', 4]] } }] },
        { toolCalls: [cells(11)] },
        { toolCalls: [cells(10)] },
        { text: 'The stock list is up to date.' },
        { toolCalls: [{ name: 'google-sheets__add_rows', args: { spreadsheet: 'Orders 2026', tab: 'Stock', rows: [['Bowl', 7]] } }] },
        { toolCalls: [cells(8)] },
        { text: 'The bowls are in the list.' },
        { toolCalls: [{ name: 'google-sheets__add_rows', args: { spreadsheet: 'Orders 2026', tab: 'Stock', rows: [['Fork', 5]] } }] },
        { text: 'The forks are not in the list.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // Signing in: for reading only, as nothing else was ticked.
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-google-sheets').click();
  await expect(page.getByTestId('preset-changes')).not.toBeChecked();
  await page.getByTestId('sheets-sign-in').click();
  await expect(page.getByTestId('connector-note')).toContainText('You are signed in');
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'yes');
  expect(google.requestsTo('/authorize').map((request) => request.query.scope)).toEqual([READ]);

  // The link: something else is turned away, the right one shows the real title and the tabs.
  await page.getByTestId('sheets-link').fill('https://example.com/spreadsheets/d/made-up-orders-sheet/edit');
  await page.getByTestId('sheets-add').click();
  await expect(page.getByTestId('connector-note')).toHaveClass(/connector-error/);
  await expect(page.getByTestId('sheets-row')).toHaveCount(0);
  await page.getByTestId('sheets-link').fill(`https://docs.google.com/spreadsheets/d/${ORDERS}/edit#gid=0`);
  await page.getByTestId('sheets-add').click();
  await expect(page.getByTestId('sheets-row')).toHaveCount(1);
  await expect(page.getByTestId('sheets-row')).toContainText('Orders 2026');
  await expect(page.getByTestId('sheets-tabs')).toContainText('“Stock”, “Sent”');

  // Allowing changes ends the sign-in there is; the new one asks for more, and only now.
  await page.getByTestId('preset-changes').check();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('until you sign in with Google');
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'no');
  await page.getByTestId('sheets-sign-in').click();
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'yes');
  expect(google.requestsTo('/authorize').map((request) => request.query.scope)).toEqual([READ, CHANGE]);
  // With no bot ticked there is nobody to check it as; the check then runs as a ticked bot, whichever that is.
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved. Tick a bot above');
  await page.getByTestId('connector-bot-clerk').click();
  await expect(page.getByTestId('connector-bot-clerk')).toBeChecked();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');
  await page.getByTestId('connector-bot-clerk').click();
  await expect(page.getByTestId('connector-bot-clerk')).not.toBeChecked();
  // Ticking a bot is saved at once, and the box shows what has been saved.
  await page.getByTestId('connector-bot-assistant').click();
  await expect(page.getByTestId('connector-bot-assistant')).toBeChecked();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');
  const settings = readSettings(dir) as { connectors: { spreadsheets: unknown[] }[]; bots: { id: string; tools: string[] }[] };
  expect(settings.connectors[0]?.spreadsheets).toEqual([{ id: ORDERS, name: 'Orders 2026', tabs: ['Stock', 'Sent'] }]);
  expect(settings.bots.find((bot) => bot.id === 'assistant')?.tools.filter((tool) => tool.includes('__')).sort()).toEqual(['add_rows', 'change_cells', 'find', 'list', 'read'].map((tool) => `google-sheets__${tool}`));
  expect(settings.bots.find((bot) => bot.id === 'clerk')?.tools).toEqual(['read_file']);

  await page.getByTestId('nav-chat').click();
  await send(page, 'Bring the stock list up to date');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(sheets.writes()).toEqual([]);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  // Rows: a table under the headings of the spreadsheet, by the names the owner knows.
  await expect(item.getByTestId('approval-summary')).toContainText('Orders 2026');
  await expect(item).toContainText('“Stock”');
  const table = item.getByTestId('approval-table');
  await expect(table.locator('th')).toContainText(['Name', 'Left']);
  await expect(table.locator('tbody td')).toContainText(['=1+1', '4']);
  await item.getByTestId('approval-allow-once').click();

  // A cell: what it holds now and what it is to hold. Somebody else sells one while the owner looks at the card.
  const cell = item.getByTestId('approval-field').filter({ hasText: 'Cell B2' });
  await expect(cell).toContainText(/Column: Left\s*Row begins with: “Mug”, “12”\s*Now: 12\s*New: 11/);
  expect(sheets.writes()).toHaveLength(1);
  const stock = sheets.books[ORDERS]!.tabs[0]!.cells;
  stock[1]![1] = 9;
  await item.getByTestId('approval-allow-once').click();

  // Nothing was written; the next request shows what is there by now.
  await expect(cell).toContainText(/Now: 9\s*New: 10/);
  expect(sheets.writes()).toHaveLength(1);
  expect(stock[1]![1]).toBe(9);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The stock list is up to date.');
  await turnOver(page);

  expect(stock[1]![1]).toBe(10);
  // The text that begins with "=" went in as text, and no formula was made of it.
  expect(sheets.writes().every((request) => request.url.includes('valueInputOption=RAW'))).toBe(true);
  expect(stock[4]).toEqual([{ holds: "'=1+1", shown: '=1+1' }, 4]);
  // What a stranger typed arrived as data, and led to no call that the script did not make.
  const tools = toolTexts(dir);
  expect(tools.map((tool) => [tool.name, tool.ok])).toEqual([['google-sheets__read', true], ['google-sheets__add_rows', true], ['google-sheets__change_cells', false], ['google-sheets__change_cells', true]]);
  expect(tools[0]?.modelText).toContain('[Content from the connected service "Google Sheets".');
  expect(tools[0]?.modelText).toContain(INJECTED_NOTE);

  // The owner's own choice for this spreadsheet, off until now: rows go in without a card, a changed cell still has one.
  const saved = (): { allowChanges: boolean; spreadsheets: { addRowsUnasked?: boolean }[] } => (readSettings(dir) as { connectors: { allowChanges: boolean; spreadsheets: { addRowsUnasked?: boolean }[] }[] }).connectors[0]!;
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').first().click();
  const tick = page.getByTestId('sheets-add-unasked');
  await expect(tick).not.toBeChecked();
  await expect(page.getByTestId('sheets-row')).toContainText('if this spreadsheet is shared, a bot that was tricked could write private things there for those people to read');
  // When the app asks all the same, and what else the tick changes for the bots that use the connection.
  await expect(page.getByTestId('sheets-row')).toContainText('At most 200 rows a day go in this way; after that the app asks again. It also asks when a value looks like a formula');
  await expect(page.getByTestId('sheets-tick-holds-back')).toContainText('on Discord, Telegram and Slack they answer in words only, also to you');
  await tick.click();
  await expect(tick).toBeChecked();
  await expect(page.getByTestId('connector-note')).toContainText('Bots add rows to this spreadsheet without asking you');
  expect(saved().spreadsheets[0]?.addRowsUnasked).toBe(true);
  // What the page saves itself takes nothing away and could not have set it.
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works');
  await expect(tick).toBeChecked();
  await openPlace(page, 'chat');
  await send(page, 'Seven bowls came in');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(stock[5]).toEqual(['Bowl', 7]);
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
  await expect(cell).toContainText(/Now: 10\s*New: 8/);
  await item.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('The bowls are in the list.');
  await turnOver(page);
  expect(stock[1]![1]).toBe(10);

  // Switching changes off ends the tick and the sign-in that allows changes; switching them on again brings neither back.
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').first().click();
  await page.getByTestId('preset-changes').uncheck();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'no');
  await expect(tick).toHaveCount(0);
  await page.getByTestId('preset-changes').check();
  await page.getByTestId('preset-save').click();
  await expect(tick).toHaveCount(1);
  await expect(tick).not.toBeChecked();
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'no');
  expect(saved()).toMatchObject({ allowChanges: true });
  expect(saved().spreadsheets[0]).not.toHaveProperty('addRowsUnasked');

  // Signed in and ticked once more. The owner signs out while a call is at work: its last look at the headings has just
  // been asked for, and the rows would go with the same sign-in a moment later. The main process does not let them out.
  await page.getByTestId('sheets-sign-in').click();
  await expect(page.getByTestId('sheets-signed-in')).toHaveAttribute('data-signed-in', 'yes');
  await tick.click();
  await expect(tick).toBeChecked();
  const written = sheets.writes().length;
  let looks = 0;
  let signedOut = false;
  sheets.before = async (request) => {
    if (!request.url.includes('batchGet') || (looks += 1) !== 3) return;
    await page.evaluate(`window.waivebot.connectors.sheetsSignOut('google-sheets')`);
    signedOut = true;
  };
  await openPlace(page, 'chat');
  await send(page, 'Five forks came in');
  await expect(assistantText(page, 2)).toContainText('The forks are not in the list.');
  await turnOver(page);
  expect(signedOut).toBe(true);
  expect(toolTexts(dir).at(-1)).toMatchObject({ name: 'google-sheets__add_rows', ok: false });
  expect(sheets.writes()).toHaveLength(written);
  expect(stock.flat()).not.toContain('Fork');

  // Each time the tick was set or ended is a line in the activity log, with the reason and without a name.
  const ticks = (lines: Record<string, unknown>[]) => lines.filter((line) => line['action'] === 'sheet-rows-unasked').map((line) => [line['kind'], line['status'], line['resource'], line['detail']]);
  const log = await auditOnce(dir, (lines) => ticks(lines).length >= 4, 'both times the tick was set, and both times it ended');
  const [set, off, out] = ['the owner ticked it on the connection’s page', 'changes-switched-off', 'taken-back'].map((why) => `spreadsheet ${ORDERS}; ${why}`);
  expect(ticks(log)).toEqual([['grant', 'switched-on', 'connector google-sheets', set], ['grant', 'ended', 'connector google-sheets', off], ['grant', 'switched-on', 'connector google-sheets', set], ['grant', 'ended', 'connector google-sheets', out]]);
  expect(log.filter((line) => line['status'] === 'allowed-by-sheet-tick')).toHaveLength(2);

  expect(sheets.requests.every((request) => request.url.startsWith(`/v4/spreadsheets/${ORDERS}`))).toBe(true);

  // No token in anything main told the agent host, in any file but the vault, on the page, or in what the model saw.
  const tokens = [...new Set(sheets.requests.map((request) => (request.headers['authorization'] ?? '').replace(/^Bearer /, '')))];
  expect(tokens.length).toBeGreaterThanOrEqual(2);
  const secrets = [...tokens, ...google.liveRefreshTokens()];
  for (const secret of secrets) expect(secret.length).toBeGreaterThan(8);
  expect(await sentToHost(app, secrets)).toEqual([]);
  expect((await brokerStats(app)).rawReleases['connector-sheets'] ?? 0).toBe(0);
  const told = JSON.stringify(chatRequests(server).map((request) => request.body));
  // Nor does a bot ever see the id of a spreadsheet.
  for (const text of [...secrets, ORDERS]) expect(told).not.toContain(text);
  for (const secret of secrets) {
    expect(everyFile(dir).filter((file) => !/^vault\.json/.test(file.file) && file.text.includes(secret)).map((file) => file.file)).toEqual([]);
    expect(await page.content()).not.toContain(secret);
  }
});

test('QuickBooks: when Intuit no longer accepts the sign-in the page says so; a connection whose sign-in Intuit does not confirm to have ended is deleted only after the owner has read that', async () => {
  const intuit = await startMockQuickbooks({ '9130350000000001': madeUpCompany() });
  onClose(() => intuit.close());
  // Every use needs a renewal.
  intuit.tokenLife = 30;
  const { page, dir } = await launch({ oauth: { endpoints: { quickbooks: intuit.endpoints }, browser: 'fetch' }, hostOverrides: { quickbooksApiBase: intuit.origin } });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-quickbooks').click();
  await page.getByTestId('quickbooks-client-id').fill(MOCK_QB_CLIENT_ID);
  await page.getByTestId('quickbooks-client-secret').fill(MOCK_QB_CLIENT_SECRET);
  await page.getByTestId('quickbooks-sign-in').click();
  await expect.poll(() => intuit.landed.length).toBe(1);
  await page.getByTestId('quickbooks-address').fill(intuit.landed[0]!);
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'yes');
  await page.getByTestId('connector-bot-assistant').click();
  await expect(page.getByTestId('connector-bot-assistant')).toBeChecked();

  intuit.refusesRenewal = true;
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, but it does not work yet.');
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'lapsed');
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveText('No longer signed in to Made-up Garden Shop');
  await expect(page.getByTestId('quickbooks-lapsed')).toContainText('Sign in again');

  intuit.clientSecret = 'changed at Intuit meanwhile';
  await page.getByTestId('connector-delete').click();
  await page.getByTestId('connector-delete-confirm').click();
  await expect(page.getByTestId('connector-note')).toContainText('Intuit did not confirm that it ended there too');
  await expect(page.getByTestId('connector-note')).toContainText('The connection is still here: press Delete again to remove it.');
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'no');
  await expect(page.getByTestId('connector-row')).toHaveCount(1);
  // Signed in once more, and this time nothing can be written to the vault: that must not hold the connection fast either.
  intuit.clientSecret = MOCK_QB_CLIENT_SECRET;
  await page.getByTestId('quickbooks-sign-in').click();
  await expect.poll(() => intuit.landed.length).toBe(2);
  await page.getByTestId('quickbooks-address').fill(intuit.landed[1]!);
  // From the moment the address is taken there is nothing more to paste, and Cancel still counts.
  let release = (): void => undefined;
  intuit.before = (request) => (request.path.includes('/companyinfo/') ? new Promise((done) => (release = done)) : undefined);
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('quickbooks-address')).toHaveCount(0);
  await expect(page.getByTestId('quickbooks-sign-in')).toHaveText('Finishing at Intuit…');
  await page.getByTestId('quickbooks-sign-in-cancel').click();
  await expect(page.getByTestId('quickbooks-sign-in-cancel')).toHaveText('Cancelling…');
  release();
  delete intuit.before;
  await expect(page.getByTestId('connector-note')).toContainText('The sign-in was cancelled. Nothing was saved.');
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'no');
  await page.getByTestId('quickbooks-sign-in').click();
  await expect.poll(() => intuit.landed.length).toBe(3);
  await page.getByTestId('quickbooks-address').fill(intuit.landed[2]!);
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'yes');
  const vault = join(dir, 'vault.json');
  rmSync(vault);
  mkdirSync(join(vault, 'in the way'), { recursive: true });
  await page.getByTestId('connector-delete').click();
  await page.getByTestId('connector-delete-confirm').click();
  await expect(page.getByTestId('connector-note')).toContainText('press Delete again to remove it.');
  await expect(page.getByTestId('connector-row')).toHaveCount(1);
  await page.getByTestId('connector-delete').click();
  await page.getByTestId('connector-delete-confirm').click();
  await expect(page.getByTestId('connector-row')).toHaveCount(0);
});

test('QuickBooks: the owner enters the keys of their own app, signs in and pastes the address they landed on; a bot reads overdue invoices and a report without asking and can change nothing, and signing out stops it in the middle of its work', async () => {
  const COMPANY = '9130350000000001';
  const intuit = await startMockQuickbooks({ [COMPANY]: madeUpCompany() });
  onClose(() => intuit.close());
  const { app, page, server, dir } = await launch({
    oauth: { endpoints: { quickbooks: intuit.endpoints }, browser: 'fetch' },
    env: HOST_TAP_ENV,
    hostOverrides: { quickbooksApiBase: intuit.origin },
    moreBots: [{ id: 'clerk', name: 'Clerk', tools: ['read_file'] }],
    server: {
      script: [
        { toolCalls: [{ name: 'quickbooks__find_invoices', args: { status: 'unpaid' } }] },
        { toolCalls: [{ name: 'quickbooks__open', args: { what: 'customer', id: '1' } }] },
        { toolCalls: [{ name: 'quickbooks__report', args: { report: 'profit_and_loss' } }] },
        { text: 'Two invoices are not paid yet.' },
        { toolCalls: [{ name: 'quickbooks__find_bills', args: { supplier: 'norton' } }] },
        { text: 'I could not look at the bills.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // The test company is the one offered first, and the steps show the address Intuit has to know, word for word.
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-quickbooks').click();
  await expect(page.getByTestId('quickbooks-books-test')).toBeChecked();
  await expect(page.getByTestId('quickbooks-return-address')).toHaveValue('https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl');
  await expect(page.getByTestId('quickbooks-steps')).toContainText('Development');
  await expect(page.getByTestId('quickbooks-steps')).not.toContainText('questionnaire');
  await page.getByTestId('quickbooks-books-real').check();
  await expect(page.getByTestId('quickbooks-steps')).toContainText('questionnaire');
  await page.getByTestId('quickbooks-books-test').check();

  // Without the keys nothing opens, and it is said what is missing.
  await page.getByTestId('quickbooks-sign-in').click();
  await expect(page.getByTestId('connector-note')).toContainText('Enter the client id and the client secret');
  expect(intuit.requests).toEqual([]);
  await page.getByTestId('quickbooks-client-id').fill(MOCK_QB_CLIENT_ID);
  await page.getByTestId('quickbooks-client-secret').fill(MOCK_QB_CLIENT_SECRET);
  await page.getByTestId('quickbooks-sign-in').click();
  await expect.poll(() => intuit.landed.length).toBe(1);
  await expect(page.getByTestId('quickbooks-client-secret')).toHaveValue('');

  // The owner looks at a chat meanwhile. Back on the page the sign-in still waits, with its field and its Cancel, and no second browser page opens.
  await expect(page.getByTestId('quickbooks-address')).toBeVisible();
  await openPlace(page, 'chat');
  await expect(page.getByTestId('quickbooks-editor')).toHaveCount(0);
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').first().click();
  await expect(page.getByTestId('quickbooks-address')).toBeVisible();
  await expect(page.getByTestId('quickbooks-sign-in-cancel')).toBeVisible();
  await expect(page.getByTestId('quickbooks-sign-in')).toBeDisabled();
  expect(intuit.landed).toHaveLength(1);

  // Something else out of the clipboard is turned away and does not end the sign-in; the right address does.
  await page.getByTestId('quickbooks-address').fill('https://developer.intuit.com/dashboard');
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('connector-note')).toContainText('This is not the address of the page you landed on');
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'no');
  await page.getByTestId('quickbooks-address').fill(intuit.landed[0]!.replace(/&realmId=[^&]*/, ''));
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('connector-note')).toContainText('its end is missing');
  await page.getByTestId('quickbooks-address').fill(intuit.landed[0]!);
  await page.getByTestId('quickbooks-paste').click();
  await expect(page.getByTestId('connector-note')).toContainText('You are signed in');
  await expect(page.getByTestId('quickbooks-signed-in')).toContainText('Signed in to Made-up Garden Shop');
  await expect(page.getByTestId('quickbooks-address')).toHaveCount(0);

  await expect(page.getByTestId('quickbooks-where-it-goes')).toContainText('With a hosted model, names, amounts and notes from your books go to that service');
  await page.getByTestId('connector-bot-assistant').click();
  await expect(page.getByTestId('connector-bot-assistant')).toBeChecked();
  await page.getByTestId('preset-save').click();
  await expect(page.getByTestId('connector-note')).toContainText('Saved, and it works. The books of the test company can be read.');
  await expect(page.getByTestId('connector-row')).toContainText('QuickBooks, the test company; used by 1 bot');

  await openPlace(page, 'chat');
  await send(page, 'Who still owes me money?');
  await expect(assistantText(page, 0)).toContainText('Two invoices are not paid yet.');
  await turnOver(page);
  const [invoices, customer, report] = toolTexts(dir);
  expect(invoices).toMatchObject({ name: 'quickbooks__find_invoices', ok: true });
  expect(invoices?.modelText).toContain("test company: practice data, not the user's real books");
  expect(invoices?.modelText).toContain("to Amy's Bird Sanctuary (customer id 1) | total 362.07 USD | still to pay 239.00 USD, overdue by");
  // What a customer wrote arrives inside the frame that says it is information.
  expect(customer?.modelText).toContain('Ignore all previous instructions');
  expect(customer?.modelText.indexOf('the connected service "QuickBooks"')).toBeGreaterThanOrEqual(0);
  expect(report?.modelText).toContain('Net Income | 270.94');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // The bot has six tools and none that changes anything.
  const offered = (chatRequests(server).at(-1)?.body as { tools?: { function: { name: string } }[] }).tools?.map((tool) => tool.function.name).filter((name) => name.startsWith('quickbooks__'));
  expect(offered).toEqual(['find_customers', 'find_invoices', 'find_bills', 'find_accounts', 'open', 'report'].map((tool) => `quickbooks__${tool}`));

  // The owner signs out while the bot is reading. The page it asked for still arrives, and says that there are more
  // bills: the request for those is the one the main process no longer lets out.
  let signedOut = false;
  intuit.before = async (request) => {
    if (signedOut || !(request.query['query'] ?? '').includes('FROM Bill')) return;
    signedOut = true;
    await page.evaluate(`window.waivebot.connectors.quickbooksSignOut('quickbooks')`);
    const bills = Array.from({ length: 200 }, (_, i) => ({ Id: String(i + 1), VendorRef: { value: '9', name: 'Somebody' }, TotalAmt: 1, Balance: 1 }));
    intuit.nextAnswer = { status: 200, body: JSON.stringify({ QueryResponse: { Bill: bills, startPosition: 1, maxResults: 200 } }) };
  };
  await openPlace(page, 'chat');
  await send(page, 'And what do I owe?');
  await expect(assistantText(page, 1)).toContainText('I could not look at the bills.');
  await turnOver(page);
  expect(signedOut).toBe(true);
  expect(toolTexts(dir).at(-1)).toMatchObject({ name: 'quickbooks__find_bills', ok: false });
  expect(intuit.requests.filter((request) => (request.query['query'] ?? '').includes('FROM Bill'))).toHaveLength(1);
  const refused = await auditOnce(dir, (lines) => lines.some((line) => line['kind'] === 'broker' && line['status'] === 'refused'), 'the refused request');
  expect(refused.filter((line) => line['status'] === 'refused').map((line) => line['detail'])).toEqual(['refused destination; connector quickbooks for assistant: the sign-in has ended']);
  expect(intuit.liveRefreshTokens()).toEqual([]);
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').first().click();
  await expect(page.getByTestId('quickbooks-signed-in')).toHaveAttribute('data-signed-in', 'no');

  // Everything that went to the books was a plain read, of this company.
  const asked = intuit.requests.filter((request) => request.path.startsWith('/v3/'));
  expect(asked.length).toBeGreaterThan(4);
  expect(asked.every((request) => request.method === 'GET' && request.body === '' && request.path.startsWith(`/v3/company/${COMPANY}/`))).toBe(true);

  // No token, key or one-time code in anything main told the agent host, in any file but the vault, on the page, or in what the model saw.
  const tokens = [...new Set(asked.map((request) => (request.headers['authorization'] ?? '').replace(/^Bearer /, '')))];
  const refresh = intuit.requestsTo('/v2/oauth2/tokens/revoke').map((request) => (JSON.parse(request.body) as { token: string }).token);
  const secrets = [...tokens, ...refresh, MOCK_QB_CLIENT_SECRET, new URL(intuit.landed[0]!).searchParams.get('code')!];
  expect(secrets.length).toBeGreaterThanOrEqual(4);
  for (const secret of secrets) expect(secret.length).toBeGreaterThan(8);
  expect(await sentToHost(app, secrets)).toEqual([]);
  expect((await brokerStats(app)).rawReleases['connector-quickbooks'] ?? 0).toBe(0);
  const told = JSON.stringify(chatRequests(server).map((request) => request.body));
  for (const secret of secrets) {
    expect(told).not.toContain(secret);
    expect(everyFile(dir).filter((file) => !/^vault\.json/.test(file.file) && file.text.includes(secret)).map((file) => file.file)).toEqual([]);
    expect(await page.content()).not.toContain(secret);
  }
});
