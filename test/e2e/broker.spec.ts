import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shopConnectorFor, startMockApi } from '../fixtures/mockApi';
import { startMockMcpHttp } from '../fixtures/mcp/httpServer';
import { MOCK_MCP_CLIENT_ID, startMockMcpAuth } from '../fixtures/mockMcpAuth';
import { startMockOAuth } from '../fixtures/mockOAuth';
import { startMockSearch } from '../fixtures/mockSearch';
import { startMockSignIn } from '../fixtures/mockSignIn';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../fixtures/mockTelegram';
import { makeTestCertificate, startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose, TEST_KEY } from './harness';
import { auditLines, brokerStats, chatBodies, HOST_TAP_ENV, openPlace, send, sentToHost, transcriptRecords, transcriptText, turnOver, waitForPicker } from './helpers';
import { everyFile } from './mailWorld';

/**
 * The credential broker (D3, SEC4, X-04): the agent host works with
 * stand-ins, and the main process puts the real value on the request at the
 * moment it leaves. Every service here is a stand-in on this computer.
 *
 * Not covered by the broker, and so not claimed here: a mailbox password
 * and a mailbox's sign-in token, a database password, an SSH key and the
 * Discord token still reach the host as themselves (SECURITY.md).
 */

test.afterEach(closeCurrent);

const HERMES = join(__dirname, '..', 'fixtures', 'hermesHome');
const SECRET = {
  model: TEST_KEY,
  login: 'canary-crm-login-9d27c41e',
  connector: 'canary-connector-key-83b2d7',
  search: 'canary-search-key-b81f09',
  telegram: MOCK_TELEGRAM_TOKEN,
  mcp: 'canary-mcp-token-9d27c1e4',
  webhook: 'canary-webhook-secret-41c7e2aa90',
  // What the fixture's .env holds for the one key this test brings over.
  imported: readFileSync(join(HERMES, '.env'), 'utf8').match(/^OPENAI_API_KEY="([^"]+)"/m)?.[1] ?? '',
};

test('X-04: one run uses a keyed model, a bot\'s saved login, a web service, a search key, an add-on server\'s key, a messaging token and an imported key; none of them is in any message the agent host was sent, any file but the vault, any request to another service, a transcript, the log, a trace or the page; a redirect elsewhere does not carry the login, and a site that echoes it back has it replaced', async () => {
  const certificate = makeTestCertificate(['crm.example.test', 'elsewhere.example.test']);
  test.skip(certificate === null, 'openssl is not installed, so no test certificate can be made');
  const cert = certificate!;
  onClose(() => cert.remove());
  const crm = await startMockWeb({ tls: { key: cert.key, cert: cert.cert } });
  const elsewhere = await startMockWeb({ tls: { key: cert.key, cert: cert.cert } });
  const api = await startMockApi({ requireKey: { value: SECRET.connector, in: 'bearer' } });
  const search = await startMockSearch();
  const telegram = await startMockTelegram();
  const remote = await startMockMcpHttp({ bearer: SECRET.mcp });
  onClose(async () => {
    await Promise.all([crm.close(), elsewhere.close(), api.close(), search.close(), telegram.stop(), remote.close()]);
  });
  search.expectKey('brave', SECRET.search);
  search.results('brave', [{ title: 'Bakery hours', url: 'https://bakery.example/hours', snippet: 'Open nine to five.' }]);
  // The site says back what it was sent, as a careless site might, and one of its pages sends the visitor elsewhere.
  crm.route('/account', (req) => ({ body: `<html><body><main><p>Account page. You sent: ${req.headers.authorization ?? 'nothing'}</p></main></body></html>` }));
  crm.redirect('/moved', 'https://elsewhere.example.test/landing');
  elsewhere.route('/landing', { body: '<html><body><main><p>Another site entirely.</p></main></body></html>' });
  expect(SECRET.imported.length).toBeGreaterThan(20);

  const fetchStep = (url: string): { toolCalls: { name: string; args: unknown }[] } => ({ toolCalls: [{ name: 'web_fetch', args: { url, credential: 'crm' } }] });
  const { app, page, server, dir } = await launch({
    keyed: true,
    env: (llm) => ({
      ...HOST_TAP_ENV,
      NODE_EXTRA_CA_CERTS: cert.caFile,
      WAIVEBOT_TEST_IMPORT_HOMES: JSON.stringify({ hermes: HERMES }),
      // The imported key belongs to a provider whose real address must never be asked from a test.
      WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': `${llm.url}/v1` }),
    }),
    hostOverrides: {
      ssrfTestHosts: { 'crm.example.test': crm.address, 'elsewhere.example.test': elsewhere.address },
      searchApiBases: { brave: search.origin },
      telegramApiBase: telegram.apiBase,
      gatewayPollMs: 50,
    },
    settings: {
      connectors: [shopConnectorFor(api)],
      search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave', enabled: true }] },
      mcp: { servers: [{ id: 'remote', label: 'Remote', enabled: false, transport: { kind: 'http', url: remote.url, auth: 'bearer' }, toolAllowlist: ['whoami'], readOnlyTools: ['whoami'] }] },
    },
    bot: {
      network: { mode: 'unrestricted' },
      credentials: [{ name: 'crm', origin: 'https://crm.example.test' }],
      tools: ['read_file', 'web_fetch', 'web_search', 'shop__list_products', 'mcp-remote__whoami'],
    },
    server: {
      script: [
        fetchStep('https://crm.example.test/account'),
        fetchStep('https://crm.example.test/moved'),
        { toolCalls: [{ name: 'shop__list_products', args: {} }] },
        { toolCalls: [{ name: 'web_search', args: { query: 'bakery opening hours' } }] },
        { toolCalls: [{ name: 'mcp-remote__whoami', args: {} }] },
        { text: 'Everything was looked up.' },
        { text: 'Answered with the imported key.' },
      ],
    },
  });
  let consoleText = '';
  app.process().stdout?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  await expect(page.getByTestId('chat-input')).toBeVisible();

  // Every secret goes in the way the owner enters it: through the bridge, into the vault.
  await page.evaluate(`(async () => {
    const w = window.waivebot;
    await w.vault.setSecret('keyed', ${JSON.stringify(SECRET.model)});
    await w.botSecrets.set('assistant', 'crm', 'https://crm.example.test', ${JSON.stringify(SECRET.login)});
    await w.connectors.setSecret('shop', 'assistant', { bearer: ${JSON.stringify(SECRET.connector)} });
    await w.serviceSecrets.set('search', 'brave', ${JSON.stringify(SECRET.search)});
    await w.serviceSecrets.set('mcp', 'remote', ${JSON.stringify(SECRET.mcp)});
    await w.webhooks.setSecret('routine-1', ${JSON.stringify(SECRET.webhook)});
    const s = await w.settings.get();
    await w.settings.set({ ...s, mcp: { servers: s.mcp.servers.map((entry) => ({ ...entry, enabled: true })) } });
  })()`);
  expect(((await page.evaluate(`window.waivebot.gateway.connect('telegram', { bot: ${JSON.stringify(SECRET.telegram)} })`)) as { state: string }).state).not.toBe('error');
  // The imported key: only OPENAI_API_KEY is ticked.
  const imported = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const preview = await w.importer.preview('hermes');
    const ids = preview.items.filter((item) => item.kind === 'persona' || item.id === 'secret-openai_api_key').map((item) => item.id);
    return w.importer.apply({ previewId: preview.previewId, itemIds: ids, importSecrets: true, botName: 'Mira' });
  })()`)) as { ok: boolean; imported: string[] };
  expect(imported.ok).toBe(true);
  expect(imported.imported).toContain('secret-openai_api_key');
  await expect.poll(async () => ((await page.evaluate('window.waivebot.mcp.status()')) as { id: string; state: string }[]).find((entry) => entry.id === 'remote')?.state, { timeout: 20_000 }).toBe('ready');
  await expect.poll(() => telegram.calls('getUpdates').length, { timeout: 20_000 }).toBeGreaterThan(0);

  // One task that uses all of them. Whatever asks is allowed once.
  await waitForPicker(page, 'keyed/mock-model');
  await send(page, 'Look everything up.');
  await expect
    .poll(
      async () => {
        if ((await page.getByTestId('approvals-badge').count()) > 0) {
          await openPlace(page, 'approvals');
          const allow = page.getByTestId('approval-item').first().getByTestId('approval-allow-once');
          if ((await allow.count()) > 0) await allow.click().catch(() => undefined);
          await openPlace(page, 'chat');
        }
        return (await page.getByTestId('message-assistant').last().textContent()) ?? '';
      },
      { timeout: 60_000, intervals: [400] },
    )
    .toContain('Everything was looked up.');
  await turnOver(page, 30_000);
  // And one reply from the provider the imported key belongs to.
  const openai = page.getByTestId('model-picker').locator('option[value^="openai/"]').first();
  await expect(openai).toHaveCount(1, { timeout: 15_000 });
  await page.getByTestId('new-chat').click();
  await page.getByTestId('model-picker').selectOption((await openai.getAttribute('value')) ?? '');
  await send(page, 'Hello with the other key');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Answered with the imported key.', { timeout: 30_000 });
  await turnOver(page, 30_000);

  // Each secret was really used, at its own service and nowhere else.
  const results = transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean; modelText: string }[];
  expect(results.map((result) => [result.name, result.ok])).toEqual([['web_fetch', true], ['web_fetch', true], ['shop__list_products', true], ['web_search', true], ['mcp-remote__whoami', true]]);
  const authOf = (headers: Record<string, string | string[] | undefined>): string => String(headers['authorization'] ?? '');
  expect(server.requests.filter((request) => request.headers['authorization'] === `Bearer ${SECRET.model}`).length).toBeGreaterThanOrEqual(6);
  expect(server.requests.filter((request) => request.headers['authorization'] === `Bearer ${SECRET.imported}`).length).toBeGreaterThanOrEqual(1);
  expect(crm.requests.filter((request) => request.path === '/account').map((request) => authOf(request.headers))).toEqual([`Bearer ${SECRET.login}`]);
  // The page that sends the visitor elsewhere got the login; the other site did not.
  expect(crm.requests.filter((request) => request.path === '/moved').map((request) => authOf(request.headers))).toEqual([`Bearer ${SECRET.login}`]);
  expect(elsewhere.requests.map((request) => [request.path, authOf(request.headers)])).toEqual([['/landing', '']]);
  expect(api.requests.filter((request) => request.headers.authorization === `Bearer ${SECRET.connector}`).length).toBe(1);
  expect(search.requests.map((request) => request.headers['x-subscription-token'])).toEqual([SECRET.search]);
  expect(remote.requests.every((request) => request.headers['authorization'] === `Bearer ${SECRET.mcp}`)).toBe(true);
  expect(telegram.requests.filter((request) => request.method === 'getUpdates').every((request) => request.tokenOk)).toBe(true);

  // A site that says the login back: the bot is shown a marker in its place. The add-on server did the same with its key.
  expect(results[0]!.modelText).toContain('Account page.');
  expect(results[0]!.modelText).not.toContain(SECRET.login);
  expect(results[1]!.modelText).toContain('Another site entirely.');
  expect(results[4]!.modelText).not.toContain(SECRET.mcp);

  const canaries = Object.values(SECRET);
  // 1. Nothing the main process told the agent host, in text or in transferred bytes.
  expect(await sentToHost(app, canaries)).toEqual([]);
  // 2. None of the brokered kinds left the main process as itself, not once.
  const stats = await brokerStats(app);
  for (const scope of ['provider', 'bot', 'connector-http', 'service-search', 'service-mcp', 'integration-telegram', 'integration-slack']) expect(stats.rawReleases[scope] ?? 0, scope).toBe(0);
  expect(stats.requests).toBeGreaterThan(10);
  // 3. No service was sent another service's secret.
  const heard: Record<string, string> = {
    model: JSON.stringify(server.requests.map((request) => request.body)),
    crm: JSON.stringify(crm.requests),
    elsewhere: JSON.stringify(elsewhere.requests),
    api: JSON.stringify(api.requests),
    search: JSON.stringify(search.requests),
    remote: JSON.stringify(remote.requests),
    telegram: JSON.stringify(telegram.requests),
  };
  const own: Record<string, string[]> = { model: [], crm: [SECRET.login], elsewhere: [], api: [SECRET.connector], search: [SECRET.search], remote: [SECRET.mcp], telegram: [] };
  for (const [service, text] of Object.entries(heard)) for (const canary of canaries) if (!own[service]!.includes(canary)) expect(text.includes(canary), `${service} heard a secret that is not its own`).toBe(false);
  // 4. No file but the vault (transcripts, the log, traces, settings, the importer's records), the page, or the console.
  const files = everyFile(dir);
  expect(files.some((entry) => entry.file.startsWith('traces'))).toBe(true);
  const html = await page.content();
  for (const canary of canaries) {
    expect(files.filter((entry) => !/^vault\.json/.test(entry.file) && entry.text.includes(canary)).map((entry) => entry.file), canary.slice(0, 12)).toEqual([]);
    expect(transcriptText(dir)).not.toContain(canary);
    expect(JSON.stringify(auditLines(dir))).not.toContain(canary);
    expect(html).not.toContain(canary);
    expect(consoleText).not.toContain(canary);
  }
  // The control: the same search finds every one of them in the vault, so it would have found them elsewhere.
  const stored = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string }>;
  const vaultText = Object.values(stored).map((entry) => Buffer.from(Buffer.from(entry.data, 'base64').toString('utf8'), 'base64').toString('utf8')).join('\n');
  for (const canary of canaries) expect(vaultText).toContain(canary);
});

test('stopping a streamed reply from a keyed model ends the request the main process was making for it', async () => {
  const { app, page, server } = await launch({ keyed: true, env: HOST_TAP_ENV, server: { scenario: { name: 'slow', delayMs: 300, text: Array.from({ length: 60 }, (_, i) => `w${String(i)}`).join(' ') } } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await page.evaluate(`window.waivebot.vault.setSecret('keyed', ${JSON.stringify(TEST_KEY)})`);
  await waitForPicker(page, 'keyed/mock-model');
  await send(page, 'A long answer, please');
  await expect(page.getByTestId('message-assistant').last()).toContainText('w2', { timeout: 20_000 });
  await page.getByTestId('stop-button').click();
  await turnOver(page);
  const turn = server.requests.filter((request) => request.path.includes('chat/completions') && request.headers['authorization'] === `Bearer ${TEST_KEY}`).at(-1);
  expect(turn).toBeDefined();
  // The model server saw its connection close long before it had finished writing.
  await expect.poll(() => turn?.clientDisconnected, { timeout: 10_000 }).toBe(true);
  expect(turn?.completed).toBe(false);
  expect((await page.getByTestId('message-assistant').last().textContent()) ?? '').not.toContain('w59');
  // It went through the main process, and the key did not go to the host.
  expect((await brokerStats(app)).requests).toBeGreaterThan(0);
  expect(await sentToHost(app, [TEST_KEY])).toEqual([]);
  expect(chatBodies(server).length).toBeGreaterThan(0);
});

test('phase 3 sign-ins: one run uses a model signed in to with ChatGPT, an add-on server signed in to and a web service signed in to; no access or refresh token is in any message the agent host was sent, any file but the vault, the transcript, the log, the page or the console', async () => {
  // Stand-ins on this computer only: nothing here was run against OpenAI's sign-in programme or any real service.
  const signIn = await startMockSignIn();
  const addOn = await startMockMcpAuth();
  const shopAuth = await startMockOAuth({ clientId: 'shop-app-client' });
  const api = await startMockApi();
  onClose(async () => {
    await Promise.all([signIn.stop(), addOn.stop(), shopAuth.stop(), api.close()]);
  });
  const connector = {
    ...shopConnectorFor(api),
    auth: { type: 'oauth2', authorizationUrl: shopAuth.endpoints.authUrl, tokenUrl: shopAuth.endpoints.tokenUrl, clientId: 'shop-app-client', scopes: ['orders.read'] },
    operations: [{ name: 'list_orders', description: 'List the orders', method: 'GET', path: '/orders', parameters: [], access: 'read' }],
  };
  const { app, page, server, dir } = await launch({
    oauth: { browser: 'fetch' },
    env: HOST_TAP_ENV,
    bot: { tools: ['read_file', 'mcp-remote__whoami', 'shop__list_orders'], allowRiskyCombination: true },
    settings: {
      integrations: { signIn: { chatgpt: signIn.routeSettings({ adapter: 'openai-chat' }) } },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: addOn.url, auth: 'oauth', oauthClientId: MOCK_MCP_CLIENT_ID }, toolAllowlist: ['whoami'], readOnlyTools: ['whoami'] }] },
      connectors: [connector],
    },
    server: { script: [{ toolCalls: [{ name: 'mcp-remote__whoami', args: {} }] }, { toolCalls: [{ name: 'shop__list_orders', args: {} }] }, { text: 'Both were asked.' }] },
  });
  signIn.setUpstream(server.url);
  let consoleText = '';
  app.process().stdout?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  await waitForPicker(page, 'mock/mock-model');

  // The three sign-ins, each through the app's own route, one after the other (one browser sign-in at a time).
  expect(await page.evaluate(`window.waivebot.signIn.start('chatgpt')`)).toEqual({ ok: true });
  expect(await page.evaluate(`window.waivebot.mcp.signIn('remote')`)).toMatchObject({ ok: true });
  expect(await page.evaluate(`window.waivebot.connectors.connectOAuth('shop', 'assistant')`)).toEqual({ ok: true });
  await expect.poll(async () => ((await page.evaluate('window.waivebot.mcp.status()')) as { id: string; state: string }[]).find((entry) => entry.id === 'remote')?.state, { timeout: 20_000 }).toBe('ready');

  // One task, through the signed-in model, that uses the add-on server and the web service.
  const option = page.getByTestId('model-picker').locator('option[value^="chatgpt/"]').first();
  await expect(option).toHaveCount(1, { timeout: 15_000 });
  await page.getByTestId('model-picker').selectOption((await option.getAttribute('value')) ?? '');
  await send(page, 'Ask the add-on who I am and list the orders.');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Both were asked.', { timeout: 30_000 });
  await turnOver(page, 30_000);
  const results = transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean }[];
  expect(results.map((result) => [result.name, result.ok])).toEqual([['mcp-remote__whoami', true], ['shop__list_orders', true]]);

  // Each token was really used, at its own service.
  const bearer = (header: string | string[] | undefined): string => String(header ?? '').replace(/^Bearer /i, '');
  const modelToken = bearer(signIn.apiCalls.filter((call) => call.path.endsWith('/chat/completions') && call.accepted).at(-1)?.authorization);
  const addOnToken = addOn.liveAccessTokens()[0] ?? '';
  const shopToken = bearer(api.requests.find((request) => request.path === '/api/orders')?.headers.authorization);
  for (const token of [modelToken, addOnToken, shopToken]) expect(token.length).toBeGreaterThan(8);
  expect(signIn.oauth.checkBearer(`Bearer ${modelToken}`)).not.toBeNull();
  expect(shopAuth.checkBearer(`Bearer ${shopToken}`)).not.toBeNull();
  expect(addOn.requests.some((request) => request.at === 'server' && (request.authorization ?? '').includes(addOnToken))).toBe(true);

  // Every token the app holds, access and refresh alike, read from the one place they belong.
  const stored = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string }>;
  const vaultText = Object.values(stored).map((entry) => Buffer.from(Buffer.from(entry.data, 'base64').toString('utf8'), 'base64').toString('utf8')).join('\n');
  const tokens = [...new Set([...vaultText.matchAll(/"(?:accessToken|refreshToken)"\s*:\s*"([^"]+)"/g)].map((match) => match[1] as string))];
  // Three sign-ins, each with an access and a refresh token.
  expect(tokens.length).toBeGreaterThanOrEqual(6);
  for (const used of [modelToken, addOnToken, shopToken]) expect(tokens).toContain(used);
  for (const refresh of [...signIn.oauth.liveRefreshTokens(), ...shopAuth.liveRefreshTokens()]) expect(tokens).toContain(refresh);

  // 1. Nothing the main process told the agent host, and none of the three kinds ever left main as itself.
  expect(await sentToHost(app, tokens)).toEqual([]);
  const stats = await brokerStats(app);
  for (const scope of ['provider', 'service-mcp', 'connector-http']) expect(stats.rawReleases[scope] ?? 0, scope).toBe(0);
  // 2. No service was sent another service's token, and the model saw none.
  const heard: Record<string, string> = { model: JSON.stringify(server.requests), signInApi: JSON.stringify(signIn.apiCalls), signInService: JSON.stringify(signIn.oauth.requests), addOn: JSON.stringify(addOn.requests), shop: JSON.stringify(api.requests), shopService: JSON.stringify(shopAuth.requests) };
  expect(heard['model']).not.toContain(modelToken);
  for (const token of tokens) expect(heard['model']?.includes(token), 'the model heard a token').toBe(false);
  for (const [service, text] of Object.entries(heard)) {
    if (!service.startsWith('signIn')) expect(text.includes(modelToken), `${service} heard the model sign-in's token`).toBe(false);
    if (service !== 'addOn') expect(text.includes(addOnToken), `${service} heard the add-on's token`).toBe(false);
    if (!service.startsWith('shop')) expect(text.includes(shopToken), `${service} heard the web service's token`).toBe(false);
  }
  // 3. No file but the vault (settings, transcripts, the activity log, traces), the page, or the console.
  const files = everyFile(dir);
  const html = await page.content();
  for (const token of tokens) {
    expect(files.filter((entry) => !/^vault\.json/.test(entry.file) && entry.text.includes(token)).map((entry) => entry.file), token.slice(0, 10)).toEqual([]);
    expect(transcriptText(dir)).not.toContain(token);
    expect(JSON.stringify(auditLines(dir))).not.toContain(token);
    expect(html).not.toContain(token);
    expect(consoleText).not.toContain(token);
  }
});
