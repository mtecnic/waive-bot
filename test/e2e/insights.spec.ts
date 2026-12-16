import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createMockOllamaNative } from '../fixtures/mockOllamaNative';
import { closeApp, closeCurrent, launch, onClose, STRACE } from './harness';
import { answerApproval, chatBodies, openPlace, readSettings, send, transcriptRecords, turnOver, waitForPicker, wireText, settingsReachedHost } from './helpers';
import type { WireBody } from './helpers';
import { NO_DICTIONARY_URL } from '../../src/main/quietChromium';

/**
 * Traces (SEC11, S13), Ollama's own API (P-342, P-023), the list of places
 * the app contacts (SEC3) and a profile from the previous version. The
 * collector and the Ollama server are stand-ins on this computer.
 */

test.afterEach(closeCurrent);

const systemOf = (sent: unknown): string => ((sent as WireBody).messages ?? []).filter((message) => message.role === 'system').map((message) => wireText(message)).join('\n');
const isHelper = (sent: unknown): boolean => systemOf(sent).includes('helper for another bot');

test('SEC11: a task with a helper and tools leaves a trace with a span per run, model call and tool call, with tokens, model and cost where a price was entered; the trace file holds no prompt text, arguments or file content; nothing is sent anywhere until the owner switches sending on', async () => {
  const received: { path: string; body: string }[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ path: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  onClose(() => new Promise<void>((resolve) => collector.close(() => resolve())));
  const endpoint = `http://127.0.0.1:${String((collector.address() as AddressInfo).port)}/v1/traces`;

  const { page, server, dir, workspaceDir } = await launch({
    // A price only counts for a model that is not on this computer, so the stand-in is entered as a hosted one here.
    provider: { local: false },
    bot: { tools: ['read_file', 'list_files', 'delegate'], delegateTo: ['helper'] },
    moreBots: [{ id: 'helper', name: 'Helper', tools: ['read_file', 'list_files'], prompt: 'You look things up.' }],
    settings: { prices: { 'mock/mock-model': { inputPerMTok: 2, outputPerMTok: 6 } }, traces: { enabled: true, exportEnabled: false, otlpEndpoint: endpoint, retentionDays: 14 } },
    server: {
      script: [
        { when: (sent) => !isHelper(sent), toolCalls: [{ name: 'read_file', args: { path: 'TRACE-ARGUMENT-CANARY.txt' } }] },
        { when: (sent) => !isHelper(sent), toolCalls: [{ name: 'delegate', args: { bot: 'helper', task: 'List what is in the folder and report back.' } }] },
        { when: isHelper, toolCalls: [{ name: 'list_files', args: {} }] },
        { when: isHelper, text: 'One file.' },
        { when: (sent) => !isHelper(sent), text: 'The helper has reported.' },
        { text: 'A second answer.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'TRACE-ARGUMENT-CANARY.txt'), 'TRACE-CONTENT-CANARY: the till holds forty pounds.');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'TRACE-PROMPT-CANARY: read the note and ask the helper to look around.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('The helper has reported.', { timeout: 30_000 });
  await turnOver(page, 30_000);
  expect(chatBodies(server)).toHaveLength(5);

  interface Span {
    kind: string;
    name: string;
    parentSpanId?: string;
    spanId: string;
    status: string;
    attributes: Record<string, string | number | boolean>;
  }
  const list = (): Promise<{ traceId: string; spans: number; tokens: { input: number; output: number }; cost?: number; title: string }[]> =>
    page.evaluate('window.waivebot.traces.list(20)') as Promise<{ traceId: string; spans: number; tokens: { input: number; output: number }; cost?: number; title: string }[]>;
  await expect.poll(async () => (await list()).length, { timeout: 15_000 }).toBe(1);
  const trace = (await list())[0]!;
  const spans = (await page.evaluate(`window.waivebot.traces.read(${JSON.stringify(trace.traceId)})`)) as Span[];
  const kinds = (kind: string): Span[] => spans.filter((span) => span.kind === kind);
  // Two runs (the bot and its helper), five model calls, three tool calls, under one task.
  expect(kinds('run')).toHaveLength(2);
  expect(kinds('model-call')).toHaveLength(5);
  expect(kinds('tool-call')).toHaveLength(3);
  expect(kinds('tool-call').map((span) => JSON.stringify(span.attributes)).join(' ')).toMatch(/read_file.*delegate.*list_files|read_file.*list_files.*delegate/);
  // Every model call says which model, how many tokens, and what it cost at the price the owner entered.
  for (const call of kinds('model-call')) {
    expect(JSON.stringify(call.attributes)).toContain('mock-model');
    expect(call.attributes['gen_ai.usage.input_tokens']).toBeGreaterThan(0);
    expect(call.attributes['gen_ai.usage.output_tokens']).toBeGreaterThan(0);
    expect(call.attributes['waivebot.cost_usd']).toBeGreaterThan(0);
  }
  expect(trace.tokens.input).toBeGreaterThan(0);
  expect(trace.tokens.output).toBeGreaterThan(0);
  expect(trace.cost ?? 0).toBeGreaterThan(0);
  // The title is not what the owner typed.
  expect(trace.title).not.toContain('TRACE-PROMPT-CANARY');
  // Every child span hangs under a span of the same trace.
  const ids = new Set(spans.map((span) => span.spanId));
  for (const span of spans) if (span.parentSpanId !== undefined) expect(ids.has(span.parentSpanId)).toBe(true);

  // On disk: counts, names and times. No words of the conversation, no arguments, no file content.
  const traceDir = join(dir, 'traces');
  const onDisk = readdirSync(traceDir, { recursive: true }).map((name) => join(traceDir, String(name))).filter((file) => existsSync(file) && !file.endsWith('/') && readdirSyncSafe(file) === null).map((file) => readFileSync(file, 'utf8')).join('\n');
  expect(onDisk.length).toBeGreaterThan(200);
  for (const never of ['TRACE-PROMPT-CANARY', 'TRACE-ARGUMENT-CANARY', 'TRACE-CONTENT-CANARY', 'List what is in the folder', 'The helper has reported', 'You look things up']) expect(onDisk).not.toContain(never);
  // The same in Settings: the task is listed and opens to its spans.
  await page.getByTestId('open-settings').click();
  const row = page.getByTestId(`trace-${trace.traceId}`);
  await row.scrollIntoViewIfNeeded();
  await page.getByTestId(`trace-open-${trace.traceId}`).click();
  await expect(page.locator('[data-testid^="trace-span-"]')).toHaveCount(spans.length);

  // Sending is off: the address is saved and nothing went to it.
  expect(received).toEqual([]);
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, traces: { ...s.traces, exportEnabled: true } }))`);
  await settingsReachedHost(page);
  await page.getByTestId('close-settings').click();
  await page.getByTestId('new-chat').click();
  await send(page, 'One more question.');
  await turnOver(page);
  await expect.poll(() => received.length, { timeout: 20_000 }).toBeGreaterThan(0);
  expect(received[0]!.path).toBe('/v1/traces');
  // What is sent is what is kept: no prompt there either.
  expect(received.map((entry) => entry.body).join('\n')).not.toMatch(/One more question|TRACE-PROMPT-CANARY|A second answer/);
});

/** Null for a file, its entries for a folder. */
function readdirSyncSafe(path: string): string[] | null {
  try {
    return readdirSync(path);
  } catch {
    return null;
  }
}

test('P-342, P-023: a provider from the "Ollama (its own API)" preset asks for its window on every call, sends thinking as a plain on or off to an old server, and finishes a task that uses a tool', async () => {
  const ollama = createMockOllamaNative({
    version: '0.9.6',
    thinkBooleanOnly: true,
    models: [{ name: 'qwen3:8b', maxContext: 40_960, loaded: true, capabilities: ['completion', 'tools', 'thinking'] }],
    replies: [{ toolCalls: [{ name: 'read_file', arguments: { path: 'notes.txt' } }] }, { text: 'The note says the shop opens at nine.' }],
  });
  const listening = await ollama.listen();
  onClose(() => listening.close());
  const { page, dir, workspaceDir } = await launch({
    settings: {
      providers: [{ id: 'ollama-direct', label: 'Ollama (its own API)', preset: 'ollama-direct', adapter: 'ollama-chat', baseUrl: listening.rootUrl, auth: 'none', local: true, compat: {}, enabled: true }],
      roles: { main: 'ollama-direct/qwen3:8b' },
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'The shop opens at nine.\n');
  await expect(page.getByTestId('model-picker').locator('option[value="ollama-direct/qwen3:8b"]')).toHaveCount(1, { timeout: 15_000 });
  await send(page, 'What does the note say?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('The note says the shop opens at nine.', { timeout: 30_000 });
  await turnOver(page, 30_000);

  const chats = ollama.chats();
  expect(chats).toHaveLength(2);
  for (const chat of chats) {
    // The window travels with each request, so the server cannot fall back to its small default.
    const options = chat['options'] as { num_ctx?: number } | undefined;
    expect(typeof options?.num_ctx).toBe('number');
    expect(options?.num_ctx).toBeGreaterThanOrEqual(16_384);
    expect(options?.num_ctx).toBeLessThanOrEqual(40_960);
    // An old server takes thinking as yes or no only; a level in words would be refused.
    if (chat['think'] !== undefined) expect(typeof chat['think']).toBe('boolean');
    expect(chat['stream']).toBe(true);
  }
  expect(chats.some((chat) => chat['think'] !== undefined)).toBe(true);
  // The conversation itself went through Ollama's own route, not the OpenAI-style one.
  expect(ollama.requests.filter((request) => request.method === 'POST' && /chat/.test(request.path)).map((request) => request.path)).toEqual(['/api/chat', '/api/chat']);
  const results = transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean }[];
  expect(results.map((result) => [result.name, result.ok])).toEqual([['read_file', true]]);
});

/**
 * What Chromium's log of its network code holds, read line by line so that a log cut short when the app closed
 * still counts: how many events, the hosts its name resolver was asked for, how often it tested for IPv6, and
 * the addresses of the requests it was given.
 */
function netLogSummary(raw: string): { events: number; resolverRequests: string[]; ipv6Checks: number; urls: string[] } {
  const typeId = (name: string): string => {
    const id = new RegExp(`"${name}":(\\d+)`).exec(raw)?.[1];
    if (id === undefined) throw new Error(`the network log does not name the event ${name}`);
    return id;
  };
  const resolver = typeId('HOST_RESOLVER_MANAGER_REQUEST');
  const ipv6 = typeId('HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK');
  const out = { events: 0, resolverRequests: [] as string[], ipv6Checks: 0, urls: [] as string[] };
  for (const line of raw.split('\n')) {
    const type = /"type":(\d+)\}?,?\s*$/.exec(line)?.[1];
    if (type === undefined || !line.includes('"source":')) continue;
    out.events += 1;
    if (type === ipv6) out.ipv6Checks += 1;
    const host = /"host":"([^"]*)"/.exec(line)?.[1];
    if (type === resolver && host !== undefined) out.resolverRequests.push(host);
    const url = /"url":"([^"]*)"/.exec(line)?.[1];
    if (url !== undefined && !out.urls.includes(url)) out.urls.push(url);
  }
  return out;
}

test('SEC3: Settings lists every place the app is set up to contact and nothing else; with nothing but a model on this computer set up, a whole run reaches no address outside this computer', async () => {
  test.skip(!existsSync(STRACE), 'strace is not installed, so the addresses the app reaches cannot be recorded');
  // Part 1: nothing set up but the model on this computer. Every connection of every process of the app is recorded.
  mkdirSync(test.info().outputDir, { recursive: true });
  const traceFile = join(test.info().outputDir, 'connects.txt');
  // --no-proxy-server: where the test machine reaches the internet through a proxy on this computer (a container
  // often does), a request to the outside is a connection to that proxy, a loopback address, and this test
  // would see nothing wrong. Without the proxy the same request shows as what it is: a name looked up, an
  // address outside this computer.
  // --log-net-log: Chromium's own record of what its network code was asked to do. The system calls show what
  // reached the network; this shows what was asked for, which also tells on a machine with no IPv6 at all,
  // where Chromium's test for IPv6 cannot even open its socket and so leaves nothing in the system calls.
  const netLogFile = join(test.info().outputDir, 'netlog.json');
  const quiet = await launch({ args: ['--no-proxy-server', `--log-net-log=${netLogFile}`], traceConnectsTo: traceFile, server: { script: [{ toolCalls: [{ name: 'list_files', args: {} }] }, { text: 'Nothing in the folder.' }] } });
  await waitForPicker(quiet.page, 'mock/mock-model');
  await send(quiet.page, 'What is in my folder?');
  await expect(quiet.page.getByTestId('message-assistant').last()).toContainText('Nothing in the folder.', { timeout: 30_000 });
  await turnOver(quiet.page, 30_000);
  // Every place of the app is opened once, Settings included, so anything that would call out on a visit does.
  for (const place of ['nav-fleet', 'nav-gateway', 'nav-tools', 'nav-connectors', 'nav-bots', 'nav-chat']) await quiet.page.getByTestId(place).click();
  await quiet.page.getByTestId('open-settings').click();
  await expect(quiet.page.getByTestId('egress-local-only')).toBeVisible();
  await expect(quiet.page.getByTestId('egress-list').locator('li')).toHaveCount(1);
  // What no setting names is said in a sentence: the look for model servers on the owner's own network.
  await expect(quiet.page.getByTestId('egress-note')).toHaveCount(1);
  await expect(quiet.page.getByTestId('egress-note')).toContainText('look for model servers on your network');
  // Long enough for the readiness check and the first look for model programs on this computer.
  await expect.poll(async () => ((await quiet.page.evaluate('window.waivebot.insights.readiness()')) as { state: string }[]).every((row) => row.state === 'ready'), { timeout: 15_000 }).toBe(true);
  await closeApp();
  // Every connect and every send that names an internet address, whatever the kind of socket.
  const connects = readFileSync(traceFile, 'utf8').split('\n').filter((line) => /sa_family=AF_INET6?\b/.test(line));
  expect(connects.length).toBeGreaterThan(3);
  const addresses = new Set(connects.map((line) => /inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)"/.exec(line)?.slice(1).find((part) => part !== undefined) ?? `unreadable: ${line}`));
  const outside = [...addresses].filter((address) => !/^127\./.test(address) && address !== '::1' && address !== '::ffff:127.0.0.1');
  expect(outside).toEqual([]);
  // Chromium's network code was asked for nothing that needs a name looked up, so its name resolver never ran
  // and its test for IPv6 (a socket opened towards 2001:4860:4860::8888, a Google address) never started.
  // The one thing it was asked for is the spelling dictionary, at the file address the app gave it.
  const asked = netLogSummary(readFileSync(netLogFile, 'utf8'));
  expect(asked.events).toBeGreaterThan(0);
  expect(asked.resolverRequests).toEqual([]);
  expect(asked.ipv6Checks).toBe(0);
  expect(asked.urls.filter((url) => !url.startsWith(NO_DICTIONARY_URL))).toEqual([]);
  await closeCurrent();

  // Part 2: one of everything is set up (and switched on where it has a switch). The list names each place, and only those.
  const { page } = await launch({
    settings: {
      connectors: [
        { kind: 'http-api', id: 'crm', name: 'CRM', enabled: true, baseUrl: 'https://crm.example.test/api', allowedHosts: [], auth: { type: 'bearer' }, operations: [{ name: 'list', description: 'Lists customers.', method: 'GET', path: '/customers', access: 'read' }] },
        { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', port: 5432, database: 'books', username: 'reader', tls: 'verify', enabled: false },
      ],
      integrations: { telegram: { enabled: true }, slack: { enabled: true }, discord: { enabled: false } },
      mail: { mailboxes: [{ id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@mail.example.test', enabled: true, imap: { host: 'imap.mail.example.test', port: 993, security: 'tls', smtpHost: 'smtp.mail.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@mail.example.test' } }] },
      search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave', enabled: true }, { id: 'mine', kind: 'searxng', label: 'Mine', enabled: true, baseUrl: 'https://search.example.test' }, { id: 'tavily', kind: 'tavily', label: 'Tavily', enabled: false }] },
      mcp: { servers: [{ id: 'remote', label: 'Remote tools', enabled: true, transport: { kind: 'http', url: 'https://tools.example.test/mcp', auth: 'none' }, toolAllowlist: [], readOnlyTools: [] }] },
      traces: { enabled: true, exportEnabled: true, otlpEndpoint: 'https://collector.example.test/v1/traces', retentionDays: 14 },
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  const listed = await page.getByTestId('egress-list').locator('li').evaluateAll((nodes) => nodes.map((node) => (node as unknown as { getAttribute(name: string): string | null }).getAttribute('data-testid') ?? ''));
  const hosts = listed.map((id) => id.replace(/^egress-/, '')).filter((host) => !host.startsWith('127.0.0.1')).sort();
  expect(hosts).toEqual(['api.search.brave.com', 'api.telegram.org', 'collector.example.test', 'crm.example.test', 'imap.mail.example.test', 'search.example.test', 'slack.com', 'smtp.mail.example.test', 'tools.example.test'].sort());
  expect(listed.filter((id) => id.startsWith('egress-127.0.0.1'))).toHaveLength(1);
  // Each says what it is for, in the owner's words.
  await expect(page.getByTestId('egress-api.telegram.org')).toContainText('Telegram');
  await expect(page.getByTestId('egress-tools.example.test')).toContainText('Remote tools');
  await expect(page.getByTestId('egress-collector.example.test')).toContainText('traces');
  await expect(page.getByTestId('egress-local-only')).toHaveCount(0);
});

test('a profile saved by the previous version (settings version 3, with Discord, a mailbox and connections) opens with everything kept, and the new parts appear switched off: no tools on messaging, no search service, no add-on server, no listening for other apps', async () => {
  const discord = { enabled: false, allowedUserIds: ['400000000000000001'], allowedChannelIds: ['300000000000000001'], allowedUserNames: { '400000000000000001': 'Sam' }, respondToMentions: true, respondToDms: true };
  const mailbox = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'shop@example.test', enabled: false, grants: [{ botId: 'assistant', read: true, draft: true }] };
  const connector = { kind: 'http-api', id: 'crm', name: 'CRM', enabled: false, baseUrl: 'https://crm.example.test/api', allowedHosts: [], auth: { type: 'bearer' }, operations: [{ name: 'list', description: 'Lists customers.', method: 'GET', path: '/customers', access: 'read' }] };
  const { page, dir } = await launch({ settings: { version: 3, integrations: { discord }, mail: { mailboxes: [mailbox] }, connectors: [connector], scheduler: { enabled: true } } });
  await waitForPicker(page, 'mock/mock-model');
  // No "your settings could not be read" banner: the old file was understood.
  await expect(page.getByTestId('settings-reset-notice')).toHaveCount(0);
  const now = (await page.evaluate('window.waivebot.settings.get()')) as Record<string, unknown> & {
    version: number;
    integrations: { discord: Record<string, unknown>; telegram: Record<string, unknown>; slack: Record<string, unknown> };
    mail: { mailboxes: Record<string, unknown>[] };
    connectors: Record<string, unknown>[];
    bots: { id: string; skills: string[] }[];
  };
  expect(now.version).toBe(8);
  // Kept.
  expect(now.integrations.discord).toMatchObject({ allowedUserIds: discord.allowedUserIds, allowedChannelIds: discord.allowedChannelIds, allowedUserNames: discord.allowedUserNames });
  expect(now.mail.mailboxes).toMatchObject([{ id: 'shop', address: 'shop@example.test', grants: [{ botId: 'assistant', read: true, draft: true }] }]);
  expect(now.connectors).toMatchObject([{ id: 'crm', baseUrl: 'https://crm.example.test/api' }]);
  expect(now['providers']).toMatchObject([{ id: 'mock' }]);
  expect(now.bots[0]).toMatchObject({ id: 'assistant', skills: [] });
  // New, and safe: nobody on a messaging platform can use a tool, nothing searches, nothing is added on, nothing listens.
  expect(now.integrations.discord).toMatchObject({ allowTools: false, userPolicies: {}, channelPolicies: {} });
  expect(now.integrations.telegram).toMatchObject({ enabled: false, allowTools: false, senders: [] });
  expect(now.integrations.slack).toMatchObject({ enabled: false, allowTools: false, senders: [] });
  expect(now['search']).toEqual({ providers: [] });
  expect(now['mcp']).toEqual({ servers: [] });
  expect(now['webhooks']).toMatchObject({ enabled: false });
  expect(now['browser']).toEqual({ allowedHosts: [], keepSignIns: false, ownBrowser: { enabled: false } });
  expect(now['plugins']).toEqual({ trustedPublishers: [], revoked: [] });
  expect(now['groups']).toEqual([]);
  expect(now['runtime']).toMatchObject({ enabled: false, autoStart: false });
  expect(now['traces']).toMatchObject({ exportEnabled: false });
  expect((await page.evaluate('window.waivebot.webhooks.status()')) as { listening: boolean }).toMatchObject({ enabled: false, listening: false });
  // The pages for the new parts open on the old profile and show them empty.
  await page.getByTestId('nav-gateway').click();
  await expect(page.getByTestId('gateway-card-state-telegram')).toHaveText('Off');
  await expect(page.getByTestId('gateway-summary-telegram')).toContainText('0 people allowed; tools for people there off');
  await page.getByTestId('nav-tools').click();
  await expect(page.getByTestId('search-none')).toBeVisible();
  await expect(page.getByTestId('skills-empty')).toBeVisible();
  await openPlace(page, 'chat');
  await send(page, 'still working?');
  await turnOver(page);
  // The file on disk is rewritten only by a change the owner makes; reading it changed nothing.
  expect((readSettings(dir) as { version: number }).version).toBe(3);
});

// ----- Phase 3 ------------------------------------------------------------------------------------------------------

test('P-381: the friction panel lists a refused tool call with when it was last seen, and counts a command that ran out of time apart from it', async () => {
  const { page, dir } = await launch({
    bot: { preset: 'auto' },
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        // A path outside the bot's folder: refused by the app before anybody is asked.
        { toolCalls: [{ name: 'write_file', args: { path: '../outside.txt', content: 'x' } }] },
        // A command that is given one second and takes five.
        { toolCalls: [{ name: 'run_command', args: { command: 'sleep 5', timeout_seconds: 1 } }] },
        { toolCalls: [{ name: 'list_files', args: { path: '.' } }] },
        { text: 'Neither worked.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write outside your folder, then wait.');
  // Whether a command asks first depends on what this computer can contain; either way the owner says yes here.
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
      { timeout: 40_000, intervals: [300] },
    )
    .toContain('Neither worked.');
  await turnOver(page);
  const results = transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; status: string }[];
  expect(results.map((result) => [result.name, result.status])).toEqual([['write_file', 'policy_refused'], ['run_command', 'timeout'], ['list_files', 'ok']]);

  await page.getByTestId('open-settings').click();
  const panel = page.getByTestId('friction-panel');
  await expect(panel).toBeVisible();
  await panel.scrollIntoViewIfNeeded();
  // Three tool calls; one refused by the app. The command that ran out of time is counted apart.
  await expect(page.getByTestId('friction-summary')).toContainText('used a tool 3 times; 1 of those');
  await expect(page.getByTestId('friction-figures')).toContainText('Commands that ran and failed or ran out of time: 1.');
  const refused = page.locator('[data-testid="friction-table-kind"] [data-testid="friction-row"]');
  await expect(refused).toHaveCount(1);
  await expect(refused.first()).toHaveAttribute('data-old', 'no');
  await expect(refused.first().locator('td').first()).toHaveText('1');
  await expect(refused.first().locator('td').last()).toHaveText(/today/i);
  const byTool = page.locator('[data-testid="friction-table-tool"] [data-testid="friction-row"]');
  await expect(byTool).toHaveCount(1);
  // The report holds counts and dates only: nothing of what was asked for is in it.
  const report = JSON.stringify(await page.evaluate('window.waivebot.insights.friction(30)'));
  expect(report).not.toContain('outside.txt');
  expect(report).not.toContain('sleep 5');
});

test('P-367: the self-check table has a line for the bots\' browser that passes; a browser that cannot be opened at start-up is said once, in plain words', async () => {
  const first = await launch({ settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } } });
  await waitForPicker(first.page, 'mock/mock-model');
  // No bot of this profile browses: nothing was checked at start-up, and there is nothing to say.
  await expect(first.page.getByTestId('startup-notice')).toHaveCount(0);
  await first.page.getByTestId('open-settings').click();
  await first.page.getByTestId('self-check-run').click();
  const browserRow = first.page.locator('[data-testid="self-check-row"][data-service="browser"]');
  await expect(browserRow).toHaveAttribute('data-state', 'pass', { timeout: 30_000 });
  await closeCurrent();

  // A bot that browses, and a start-up check that is made to fail.
  const { page } = await launch({
    env: { WAIVEBOT_TEST_BROWSER: JSON.stringify({ failStartupCheck: true }) },
    bot: { network: { mode: 'unrestricted' }, tools: ['read_file', 'browser_open', 'browser_read'], allowRiskyCombination: true },
  });
  await waitForPicker(page, 'mock/mock-model');
  const notice = page.getByTestId('startup-notice');
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(notice).toContainText('The separate browser window that bots use could not be opened on this computer');
  await expect(notice).toContainText('Everything else works');
  // Everything else does: a chat still answers.
  await send(page, 'hello');
  await expect(page.getByTestId('message-assistant').first()).toContainText('You said: hello');
});

test('a profile saved by the previous version (settings version 4, with a search service, an add-on server, messaging and a mailbox) opens with everything kept, and every part of phase 3 appears switched off', async () => {
  const mailbox = { id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', enabled: false, imap: { host: 'mail.example.test', port: 993, security: 'tls', smtpHost: 'mail.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' }, grants: [{ botId: 'assistant', read: true, draft: true }] };
  const connector = { kind: 'http-api', id: 'crm', name: 'CRM', enabled: false, baseUrl: 'https://crm.example.test/api', allowedHosts: [], auth: { type: 'oauth2', authorizationUrl: 'https://crm.example.test/authorize', tokenUrl: 'https://crm.example.test/token', clientId: 'crm-client', scopes: ['read'] }, operations: [{ name: 'add', description: 'Adds a customer.', method: 'POST', path: '/customers', access: 'write' }] };
  const servers = [{ id: 'remote', label: 'Remote', enabled: false, transport: { kind: 'http', url: 'https://tools.example.test/mcp', auth: 'bearer' }, toolAllowlist: ['whoami'], readOnlyTools: ['whoami'] }];
  const search = { providers: [{ id: 'brave', kind: 'brave', label: 'Brave', enabled: false }] };
  const telegram = { enabled: false, allowTools: false, senders: [] };
  const { page, dir } = await launch({
    settings: { version: 4, mail: { mailboxes: [mailbox] }, connectors: [connector], mcp: { servers }, search, integrations: { telegram }, browser: { allowedHosts: ['shop.example.test'], keepSignIns: false }, agent: { thinking: 'off', localProfile: 'off' } },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('settings-reset-notice')).toHaveCount(0);
  const now = (await page.evaluate('window.waivebot.settings.get()')) as Record<string, unknown> & {
    version: number;
    mail: { mailboxes: Record<string, unknown>[] };
    connectors: { auth: Record<string, unknown>; operations: Record<string, unknown>[] }[];
    mcp: { servers: { transport: Record<string, unknown> }[] };
    bots: Record<string, unknown>[];
    providers: Record<string, unknown>[];
    integrations: Record<string, unknown>;
    agent: Record<string, unknown>;
    browser: Record<string, unknown>;
  };
  expect(now.version).toBe(8);
  // Kept, exactly.
  expect(now.mail.mailboxes).toMatchObject([{ id: 'shop', address: 'shop@example.test', grants: [{ botId: 'assistant', read: true, draft: true }] }]);
  expect(now.connectors).toMatchObject([{ id: 'crm', baseUrl: 'https://crm.example.test/api', auth: { type: 'oauth2', clientId: 'crm-client' } }]);
  expect(now.mcp.servers).toMatchObject([{ id: 'remote', transport: { kind: 'http', url: 'https://tools.example.test/mcp', auth: 'bearer' }, toolAllowlist: ['whoami'] }]);
  expect(now['search']).toMatchObject(search);
  expect(now.providers).toMatchObject([{ id: 'mock' }]);
  expect(now.browser).toMatchObject({ allowedHosts: ['shop.example.test'], keepSignIns: false });
  expect(now.agent).toMatchObject({ thinking: 'off', localProfile: 'off' });

  // New, and off: nothing of phase 3 is switched on by opening an old profile.
  expect(now['engines']).toEqual({ entries: {}, requireReview: true });
  expect(now['desktop']).toEqual({ enabled: false, apps: [] });
  expect(now['voice']).toMatchObject({ enabled: false, stt: { flavor: 'auto' }, tts: { flavor: 'auto' }, quickEntry: { enabled: false } });
  expect(now['relay']).toEqual({ enabled: false, features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false } });
  expect(now['flows']).toEqual([]);
  expect((now.integrations as { signIn: unknown }).signIn).toEqual({ chatgpt: { enabled: false, adapter: 'openai-responses', scopes: [] } });
  expect(now.agent).toMatchObject({ executionBackend: 'local', presummary: false });
  expect(now.browser).toMatchObject({ ownBrowser: { enabled: false } });
  for (const bot of now.bots) expect(bot).toMatchObject({ review: 'off', allowRiskyCombination: false });
  for (const tool of ['calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint']) expect((now.bots[0] as { tools: string[] }).tools).not.toContain(tool);
  // Old entries read as what they always were: only the inbox, a JSON body, a public client, a key and not a sign-in.
  expect(now.mail.mailboxes[0]).toMatchObject({ folders: [] });
  expect(now.connectors[0]?.auth).toMatchObject({ clientAuth: 'none' });
  expect(now.connectors[0]?.operations[0]).toMatchObject({ bodyEncoding: 'json' });
  expect(now.mcp.servers[0]?.transport).not.toHaveProperty('oauthClientId');
  for (const provider of now.providers) expect(provider).not.toHaveProperty('signIn');

  // What the app reports for itself agrees: nothing reviewed, no run, no device, nobody signed in, no microphone.
  const state = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    return { reviews: await w.review.list(), runs: await w.flows.runs(), desktop: await w.desktop.status(), voice: await w.voice.status(), relay: await w.relay.status(), signIn: await w.signIn.status('chatgpt'), engines: await w.engines.status() };
  })()`)) as { reviews: unknown[]; runs: unknown[]; desktop: { available: boolean }; voice: unknown; relay: { state: string; peers: unknown[] }; signIn: { configured: boolean; signedIn: boolean }; engines: { enabled: boolean }[] };
  expect([state.reviews, state.runs]).toEqual([[], []]);
  expect(state.desktop.available).toBe(false);
  expect(state.voice).toEqual({ stt: false, tts: false, micAllowed: false });
  expect(state.relay).toMatchObject({ state: 'unavailable', peers: [] });
  expect(state.signIn).toMatchObject({ configured: false, signedIn: false });
  expect(state.engines.every((engine) => !engine.enabled)).toBe(true);
  // Simple mode, as the old profile had it: no new place in the rail.
  for (const place of ['review', 'flows', 'power']) await expect(page.getByTestId(`nav-${place}`)).toHaveCount(0);
  await send(page, 'still working?');
  await turnOver(page);
  // Reading the old file changed nothing on disk.
  expect((readSettings(dir) as { version: number }).version).toBe(4);
  for (const folder of ['relay', 'reviews', 'flows', 'signin']) expect(existsSync(join(dir, folder)), folder).toBe(false);
});
