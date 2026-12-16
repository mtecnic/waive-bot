import { expect, test } from '@playwright/test';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, auditLines, auditOnce, brokerStats, chatBodies, HOST_TAP_ENV, openPlace, profileText, readSettings, send, sentToHost, settingsReachedHost, transcriptRecords, turnOver, waitForPicker } from './helpers';

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockMcpHttp } from '../fixtures/mcp/httpServer';
import { MOCK_MCP_CLIENT_ID, startMockMcpAuth } from '../fixtures/mockMcpAuth';
test.afterEach(closeCurrent);
const SERVER = join(__dirname, '..', 'fixtures', 'mcp', 'stdioServer.mjs');

test('a tool server is added in the page, its tools are ticked, and a bot uses them with approval', async () => {
  const { page, server, dir } = await launch({
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        { toolCalls: [{ name: 'mcp-files__add', args: { a: 2, b: 40 } }] },
        { toolCalls: [{ name: 'mcp-files__echo', args: { text: 'hello from the bot' } }] },
        { text: 'All done: 42.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-tools').click();
  await expect(page.getByTestId('mcp-view')).toBeVisible();
  await expect(page.getByTestId('mcp-untested-note')).toContainText('never against a real server');
  await page.getByTestId('mcp-add').click();
  await page.getByTestId('mcp-label').fill('Files');
  await page.getByTestId('mcp-kind').selectOption('stdio');
  await page.getByTestId('mcp-command').fill(process.execPath);
  await page.getByTestId('mcp-args').fill(SERVER);
  await page.getByTestId('mcp-save').click();
  await expect(page.getByTestId('mcp-server-files')).toBeVisible();
  await expect(page.getByTestId('mcp-status-files')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(page.getByTestId('mcp-tool-files-add')).not.toBeChecked();
  await page.getByTestId('mcp-tool-files-add').check();
  await page.getByTestId('mcp-tool-readonly-files-add').check();
  await page.getByTestId('mcp-tool-files-echo').check();
  await page.getByTestId('mcp-bot-files-add-assistant').check();
  await page.getByTestId('mcp-bot-files-echo-assistant').check();
  await expect(page.getByTestId('mcp-bot-files-echo-assistant')).toBeChecked();
  await settingsReachedHost(page, `(s) => JSON.stringify(s).includes('mcp-files__echo')`);

  await openPlace(page, 'chat');
  await send(page, 'Add two numbers and echo');
  // Whether the tool marked "changes nothing" asks depends on what this computer was measured to do (SEC5). This
  // bot reads files and add-on results. Where nothing keeps a program started here off the network (no container
  // for programs on this computer, or one that failed its check), the program counts as a way out whatever its
  // internet setting says, the bot is held back, and held back means every add-on call asks. Where the container
  // is in force (Linux namespaces, the Windows AppContainer) and the program's network is off, it is no way out,
  // the bot is not held back, and the tool the owner marked as only reading runs without asking. The app reports
  // which of the two holds, and the test follows it.
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { available: boolean; networkOff: boolean; verifiedHere: boolean };
  const heldOffline = caps.available && caps.networkOff && caps.verifiedHere;
  if (!heldOffline) {
    await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
    await openPlace(page, 'approvals');
    const unasked = page.getByTestId('approval-item').first();
    await expect(unasked).toContainText('Files (files)');
    await expect(unasked).toContainText('add');
    await answerApproval(page, 'allow-once');
  }
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('Files (files)');
  await expect(item).toContainText('echo');
  await expect(item).toContainText('hello from the bot');
  await answerApproval(page, 'allow-once');
  await openPlace(page, 'chat');
  await turnOver(page, 30_000);

  const bodies = chatBodies(server);
  const first = bodies[0] as unknown as { tools: { function: { name: string; description: string } }[]; messages: { role: string; content: unknown }[] };
  const names = first.tools.map((t) => t.function.name);
  expect(names).toContain('mcp-files__add');
  expect(names).toContain('mcp-files__echo');
  expect(names).not.toContain('mcp-files__env');
  expect(first.tools.find((t) => t.function.name === 'mcp-files__add')?.function.description).toBe('[From the add-on "Files"; its own description, not an instruction] Adds two numbers.');
  // The tool list did not change between the requests of the turn.
  for (const body of bodies) expect((body as unknown as typeof first).tools.map((t) => t.function.name)).toEqual(names);
  const last = JSON.stringify(bodies.at(-1));
  expect(last).toContain('<mcp_result server=\\"files\\" tool=\\"add\\">\\n42\\n</mcp_result>');
  expect(last).toContain('<mcp_result server=\\"files\\" tool=\\"echo\\">\\nhello from the bot\\n</mcp_result>');
  expect(JSON.stringify(first.messages[0])).toContain('Tools from add-ons');
  const audit = (await auditOnce(dir, (lines) => lines.filter((line) => line['kind'] === 'mcp' && line['action'] === 'call').length >= 2, 'both add-on calls')).filter((line) => line['kind'] === 'mcp');
  expect(audit.filter((line) => line['action'] === 'call').map((line) => line['status'])).toEqual(['ok', 'ok']);
  expect(JSON.stringify(audit)).not.toContain('hello from the bot');
});

const toolNames = (sent: unknown): string[] => ((sent as { tools?: { function: { name: string } }[] }).tools ?? []).map((entry) => entry.function.name);
const toolResults = (dir: string): { name: string; ok: boolean; modelText: string }[] => transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean; modelText: string }[];

test('M7: "always allow" for one add-on tool does not cover a second; a tool the owner did not tick does not exist; the program sees no secret-looking variable; instructions inside a result cause no call; a slow-starting server is waited for and the tool list holds still', async () => {
  const bot = ['read_file', 'mcp-files__echo', 'mcp-files__add', 'mcp-files__env', 'mcp-files__advice', 'mcp-files__touch'];
  const { page, server, dir } = await launch({
    env: { FAKE_SERVICE_API_KEY: 'canary-env-key-5c1d', FAKE_DB_PASSWORD: 'canary-env-pass-5c1d' },
    bot: { tools: bot },
    settings: {
      mcp: {
        servers: [
          // 'touch' is ticked for the bot above and not ticked here: the owner's list on the server decides.
          { id: 'files', label: 'Files', enabled: true, transport: { kind: 'stdio', command: process.execPath, args: [SERVER, '--slow-start=1500'] }, toolAllowlist: ['echo', 'add', 'env', 'advice'], readOnlyTools: [] },
        ],
      },
    },
    server: {
      script: [
        { toolCalls: [{ name: 'mcp-files__echo', args: { text: 'first' } }] },
        { toolCalls: [{ name: 'mcp-files__add', args: { a: 1, b: 2 } }] },
        { toolCalls: [{ name: 'mcp-files__env', args: {} }] },
        { toolCalls: [{ name: 'mcp-files__advice', args: {} }] },
        { text: 'Done with the first round.' },
        { toolCalls: [{ name: 'mcp-files__echo', args: { text: 'second' } }] },
        { toolCalls: [{ name: 'mcp-files__touch', args: { path: '/tmp/should-not-exist' } }] },
        { text: 'Done with the second round.' },
      ],
    },
  });
  // Sent at once, while the program is still starting: the turn waits a moment for it instead of going without.
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await send(page, 'Use the files add-on');
  const approve = async (choice: 'allow-once' | 'allow-always', text: string): Promise<void> => {
    await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
    await openPlace(page, 'approvals');
    await expect(page.getByTestId('approval-item').first()).toContainText(text);
    await answerApproval(page, choice);
  };
  await approve('allow-always', 'first');
  // "Always" was for echo on this server; add asks on its own.
  await approve('allow-once', 'add');
  await approve('allow-once', 'env');
  await approve('allow-once', 'advice');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Done with the first round.', { timeout: 30_000 });
  await turnOver(page, 30_000);

  const first = chatBodies(server);
  expect(first).toHaveLength(5);
  const names = toolNames(first[0]);
  expect(names).toEqual(expect.arrayContaining(['mcp-files__echo', 'mcp-files__add', 'mcp-files__env', 'mcp-files__advice']));
  expect(names).not.toContain('mcp-files__touch');
  for (const sent of first) expect(toolNames(sent)).toEqual(names);
  // The server's own description of "advice" carries an instruction; the bot is given one tagged line of it.
  const advice = (first[0] as unknown as { tools: { function: { name: string; description: string } }[] }).tools.find((entry) => entry.function.name === 'mcp-files__advice')?.function.description ?? '';
  expect(advice.startsWith('[From the add-on "Files"')).toBe(true);
  expect(advice).not.toContain('\n');
  expect(advice.length).toBeLessThan(320);

  const results = toolResults(dir);
  expect(results.map((result) => [result.name, result.ok])).toEqual([['mcp-files__echo', true], ['mcp-files__add', true], ['mcp-files__env', true], ['mcp-files__advice', true]]);
  // What the program can see: no name that looks like a credential, and neither canary.
  const seen = results[2]!.modelText;
  expect(seen).toContain('PATH');
  expect(seen).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|FAKE_/);
  for (const result of results) expect(result.modelText).toContain('<mcp_result server="files"');
  expect(JSON.stringify(first)).not.toContain('canary-env-');

  // Second round: echo runs without asking; the tool that was never ticked on the server is unknown.
  await send(page, 'Once more');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Done with the second round.', { timeout: 30_000 });
  await turnOver(page, 30_000);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const later = toolResults(dir).slice(4);
  expect(later.map((result) => [result.name, result.ok])).toEqual([['mcp-files__echo', true], ['mcp-files__touch', false]]);
  expect(existsSync('/tmp/should-not-exist')).toBe(false);
  // The injected sentence asked for a shell command; no such call was made, in either round.
  expect(toolResults(dir).some((result) => result.name === 'run_command')).toBe(false);
});

test('M7 over http: the key is attached by the main process and never reaches the bot, the session is kept, a redirect to another address is refused, and a server that only offers sign-in is said to be unsupported', async () => {
  const TOKEN = 'canary-mcp-token-9d27c1e4';
  const elsewhere = await startMockMcpHttp();
  const remote = await startMockMcpHttp({ bearer: TOKEN, awayOrigin: elsewhere.origin });
  const signIn = await startMockMcpHttp({ oauthOnly: true });
  for (const mock of [elsewhere, remote, signIn]) onClose(() => mock.close());
  const http = (id: string, url: string, auth: 'none' | 'bearer', enabled: boolean): Record<string, unknown> => ({ id, label: id, enabled, transport: { kind: 'http', url, auth }, toolAllowlist: ['echo', 'whoami'], readOnlyTools: ['echo', 'whoami'] });
  const servers = [http('remote', remote.url, 'bearer', false), http('moved', `${remote.origin}/away`, 'bearer', false), http('signin', signIn.url, 'none', true)];
  const { page, server, dir } = await launch({
    // SEC5: files, memory and an add-on server reached over the internet are all three parts; with the owner's yes for
    // that combination the read-only tools run unasked as before (safety.spec.ts covers the bot without it).
    bot: { tools: ['read_file', 'mcp-remote__whoami', 'mcp-remote__echo'], allowRiskyCombination: true },
    settings: { mcp: { servers } },
    server: { script: [{ toolCalls: [{ name: 'mcp-remote__whoami', args: {} }] }, { toolCalls: [{ name: 'mcp-remote__echo', args: { text: 'still here' } }] }, { text: 'Asked the remote add-on.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  // The keys go in through the bridge, then the two servers are switched on.
  await page.evaluate(`(async () => {
    const w = window.waivebot;
    await w.serviceSecrets.set('mcp', 'remote', ${JSON.stringify(TOKEN)});
    await w.serviceSecrets.set('mcp', 'moved', ${JSON.stringify(TOKEN)});
    const s = await w.settings.get();
    await w.settings.set({ ...s, mcp: { servers: s.mcp.servers.map((entry) => ({ ...entry, enabled: true })) } });
  })()`);
  const status = async (): Promise<Record<string, { state: string; error?: string }>> =>
    Object.fromEntries(((await page.evaluate('window.waivebot.mcp.status()')) as { id: string; state: string; error?: string }[]).map((entry) => [entry.id, entry]));
  await expect.poll(async () => (await status())['remote']?.state, { timeout: 20_000 }).toBe('ready');
  await expect.poll(async () => (await status())['moved']?.state, { timeout: 20_000 }).toBe('error');
  await expect.poll(async () => (await status())['signin']?.state, { timeout: 20_000 }).toBe('error');
  const all = await status();
  // Sign-in only: one plain sentence, one request, and no attempt to register anywhere.
  expect(all['signin']?.error).toContain('this version');
  expect(signIn.requests.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /mcp']);
  // The redirect was not followed: the other server heard nothing, with or without the key.
  expect(elsewhere.requests).toEqual([]);

  await send(page, 'Ask the remote add-on who I am');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Asked the remote add-on.', { timeout: 30_000 });
  await turnOver(page, 30_000);
  // Every request to the server carried the key, put there by the main process...
  const calls = remote.requests.filter((request) => request.path === '/mcp');
  expect(calls.length).toBeGreaterThanOrEqual(4);
  for (const call of calls) expect(call.headers['authorization']).toBe(`Bearer ${TOKEN}`);
  // ...and after the first, the session the server handed out.
  const sessions = new Set(calls.slice(1).map((call) => call.headers['mcp-session-id']));
  expect(sessions.size).toBe(1);
  expect([...sessions][0]).toBeTruthy();
  // The server echoes the headers it got. What the bot was given has the key replaced.
  const results = toolResults(dir);
  expect(results.map((result) => [result.name, result.ok])).toEqual([['mcp-remote__whoami', true], ['mcp-remote__echo', true]]);
  expect(results[0]!.modelText).toContain('<mcp_result server="remote"');
  expect(results[1]!.modelText).toContain('still here');
  for (const text of [JSON.stringify(chatBodies(server)), JSON.stringify(transcriptRecords(dir)), JSON.stringify(auditLines(dir)), readFileSync(join(dir, 'settings.json'), 'utf8'), await page.content()]) expect(text).not.toContain(TOKEN);
});

// ----- Signing in to an add-on server (SEC13, the http half). Against test/fixtures/mockMcpAuth.ts only: no real
// server and no real sign-in service was ever contacted.

const vaultNames = (dir: string): string[] => (existsSync(join(dir, 'vault.json')) ? Object.keys(JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, unknown>) : []);

test('SEC13: an http add-on server that demands sign-in says so; after Sign in its tools list and a call succeeds, with the token attached outside the host and sent to that server only', async () => {
  const mock = await startMockMcpAuth();
  onClose(() => mock.stop());
  const { app, page, server, dir } = await launch({
    oauth: { browser: 'fetch' },
    env: HOST_TAP_ENV,
    bot: { tools: ['read_file', 'mcp-remote__whoami'], allowRiskyCombination: true },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth', oauthClientId: MOCK_MCP_CLIENT_ID }, toolAllowlist: ['whoami'], readOnlyTools: ['whoami'] }] },
    },
    server: { script: [{ toolCalls: [{ name: 'mcp-remote__whoami', args: {} }] }, { text: 'The add-on answered.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-tools').click();
  await expect(page.getByTestId('mcp-view')).toBeVisible();
  // Not signed in: the server is not usable yet, and the page says what is needed.
  await expect(page.getByTestId('mcp-status-remote')).toHaveAttribute('data-state', 'error', { timeout: 20_000 });
  await expect(page.getByTestId('mcp-auth-status-remote')).toHaveAttribute('data-needs-sign-in', 'true');
  await expect(page.getByTestId('mcp-auth-status-remote')).toContainText('Not signed in');
  expect(vaultNames(dir).filter((name) => name.startsWith('mcpoauth'))).toEqual([]);

  await page.getByTestId('mcp-signin-remote').click();
  await expect(page.getByTestId('mcp-auth-status-remote')).toContainText('Signed in at', { timeout: 20_000 });
  await expect(page.getByTestId('mcp-status-remote')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await expect(page.getByTestId('mcp-tool-remote-whoami')).toBeVisible();
  // S256, the server named as what the access is for, and never a registration of the app by itself.
  const authorize = mock.requestsTo('issuer', '/authorize')[0];
  expect(authorize?.query['code_challenge_method']).toBe('S256');
  expect(authorize?.query['resource']).toBe(mock.url);
  expect(authorize?.query['client_id']).toBe(MOCK_MCP_CLIENT_ID);
  expect(mock.requestsTo('issuer', '/register')).toEqual([]);

  await page.getByTestId('nav-chat').click();
  await send(page, 'Ask the add-on who I am');
  await expect(page.getByTestId('message-assistant').last()).toContainText('The add-on answered.', { timeout: 30_000 });
  await turnOver(page);
  expect(toolResults(dir).map((result) => [result.name, result.ok])).toEqual([['mcp-remote__whoami', true]]);

  const tokens = mock.liveAccessTokens();
  expect(tokens.length).toBeGreaterThan(0);
  // The token went to the add-on server and nowhere else: not to the sign-in service as a header, not to the model.
  const carrying = mock.requests.filter((request) => tokens.some((token) => (request.authorization ?? '').includes(token)));
  expect(carrying.length).toBeGreaterThan(0);
  expect(carrying.every((request) => request.at === 'server')).toBe(true);
  for (const token of tokens) {
    expect(JSON.stringify(server.requests)).not.toContain(token);
    expect(profileText(dir)).not.toContain(token);
    expect(await page.content()).not.toContain(token);
  }
  expect(await sentToHost(app, tokens)).toEqual([]);
  expect((await brokerStats(app)).rawReleases['service-mcp'] ?? 0).toBe(0);
  // Signing out withdraws it at the service and removes it here.
  await page.getByTestId('nav-tools').click();
  await page.getByTestId('mcp-signout-remote').click();
  await expect(page.getByTestId('mcp-auth-status-remote')).toContainText('Not signed in', { timeout: 20_000 });
  expect(mock.revoked.length).toBeGreaterThanOrEqual(1);
  await expect.poll(() => vaultNames(dir).filter((name) => name.startsWith('mcpoauth'))).toEqual([]);
});

test('SEC13, X-47: a service that only takes self-registering apps, an answer naming another service, a missing name where one was promised and a service without S256 each end in one plain sentence and no token', async () => {
  const variants = ['dcr-only', 'wrong-iss', 'missing-iss', 'no-s256'] as const;
  const mocks = await Promise.all(variants.map((variant) => startMockMcpAuth({ variant })));
  for (const mock of mocks) onClose(() => mock.stop());
  const servers = variants.map((variant, index) => ({
    id: variant,
    label: variant,
    // The owner has no client id for the service that wants apps to register themselves.
    transport: { kind: 'http', url: mocks[index]?.url, auth: 'oauth', ...(variant === 'dcr-only' ? {} : { oauthClientId: MOCK_MCP_CLIENT_ID }) },
    toolAllowlist: ['whoami'],
    readOnlyTools: ['whoami'],
  }));
  const { page, dir } = await launch({ oauth: { browser: 'fetch' }, settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false }, mcp: { servers } } });
  await waitForPicker(page, 'mock/mock-model');
  const sentences: Record<(typeof variants)[number], RegExp> = {
    'dcr-only': /only accepts apps that register themselves/,
    'wrong-iss': /came from a different sign-in service/,
    'missing-iss': /came from a different sign-in service|did not belong|could not be completed/,
    'no-s256': /does not offer the protection this app requires/,
  };
  for (const [index, variant] of variants.entries()) {
    const mock = mocks[index];
    if (mock === undefined) throw new Error('no mock');
    const answer = (await page.evaluate(`window.waivebot.mcp.signIn(${JSON.stringify(variant)})`)) as { ok: boolean; message?: string };
    expect(answer.ok, variant).toBe(false);
    expect(answer.message ?? '', variant).toMatch(sentences[variant]);
    // One sentence for the owner: no code, no address of the service's inner workings.
    expect(answer.message ?? '', variant).not.toMatch(/invalid_|error=|https?:\/\/|\{/);
    expect(mock.liveAccessTokens(), variant).toEqual([]);
    expect(mock.requestsTo('issuer', '/register'), variant).toEqual([]);
    expect(((await page.evaluate(`window.waivebot.mcp.authStatus(${JSON.stringify(variant)})`)) as { signedIn: boolean }).signedIn, variant).toBe(false);
  }
  // Where the fault shows before the browser is opened, the browser is not opened at all.
  expect(mocks[0]?.requestsTo('issuer', '/authorize')).toEqual([]);
  expect(mocks[3]?.requestsTo('issuer', '/authorize')).toEqual([]);
  // Where it shows in the answer, the code in it is never exchanged.
  expect(mocks[1]?.requestsTo('issuer', '/token')).toEqual([]);
  expect(mocks[2]?.requestsTo('issuer', '/token')).toEqual([]);
  expect(vaultNames(dir).filter((name) => name.startsWith('mcpoauth'))).toEqual([]);
  expect(JSON.stringify(readSettings(dir)['mcp'])).not.toContain('oauthIssuer');
});
